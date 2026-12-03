/**
 * Injury raw archival + seven-day retention entry.
 * Plan: metadata only (no S3 writes, no deletes).
 * Execute archive: requires ALLOW_EXPORT + egress budget; create-only publishes.
 * Execute expire: requires verified season archives + selection auth; SECURITY DEFINER delete.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { verifyRawInjuriesArchiveGate, type ArchiveS3Reader } from '@/lib/prune/archive-gate';
import { evaluateInjuryTransitionCoverage } from '@/lib/prune/injury-coverage-gate';
import { evaluateMaxDeleteGuard } from '@/lib/prune/max-delete-guard';
import {
  countRawInjuriesEligible,
  countRawInjuriesTotal,
  listSeasonsWithEligibleRawInjuries,
  loadInjuryCandidateStats,
  loadInjuryCutoffEt,
  resolveInjuryRawRetentionDays,
} from '@/lib/injuries/retention';
import {
  publishInjuryRawArchives,
  listInjuryEligibleArchivePartitions,
  type InjuryArchiveObjectStore,
} from '@/lib/injuries/raw-archive-publish';
import {
  INJURY_RAW_EXPIRE_MAX_ROWS,
  estimateInjuryNdjsonBytes,
} from '@/lib/injuries/raw-archive-budget';
import {
  assertInjuryRawExecuteAuthorization,
  buildInjuryRawRetentionManifest,
  injuryRawManifestSha256,
  injuryRawSelectionSha256,
  type InjuryRawExpireItem,
  type InjuryRawRetentionManifest,
} from '@/lib/injuries/retention-manifest';
import {
  InjuryRawRetentionError,
  injuryRawExportAuthorized,
  injuryRawRetentionRunnerMode,
  injuryRawRetentionScheduled,
  resolveInjuryRawEgressBudgetBytes,
  type InjuryRawRetentionMode,
} from '@/lib/injuries/retention-production';
import { buildEntityPrefix, buildPartitionKey } from '@/scripts/archive/archive-entity-core';

export type InjuryRawRetentionOutcome =
  | 'disabled'
  | 'no_eligible_records'
  | 'planned_archival'
  | 'archive_created'
  | 'archive_verified'
  | 'expiration_complete'
  | 'missing_archive'
  | 'archive_integrity_failure'
  | 'manifest_mismatch'
  | 'lock_refusal'
  | 'database_failure'
  | 'egress_budget_refusal'
  | 'deadline_exhaustion'
  | 'unauthorized'
  | 'coverage_blocked'
  | 'export_not_authorized';

export type InjuryRawRetentionEntryResult = {
  status: 'disabled' | 'planned' | 'executed' | 'blocked' | 'unconfigured' | 'overlap';
  mode: InjuryRawRetentionMode;
  outcome: InjuryRawRetentionOutcome;
  eligible: number;
  protected: number;
  expired: number;
  reason?: string;
  cutoffEt?: string | null;
  seasons?: number[];
  estimatedArchiveBytes?: number;
  estimatedEgressBytes?: number;
  transferredPayloadBytes?: number;
  selectionSha256?: string;
  manifestSha256?: string;
  mutations: {
    database: number;
    archivesWritten: number;
    archivesVerifiedExisting: number;
  };
  durationMs: number;
};

export type InjuryRawRetentionDeps = {
  pool: Pool;
  archiveStore: InjuryArchiveObjectStore;
  archiveReader: ArchiveS3Reader;
  rawPrefix: string;
  env: NodeJS.ProcessEnv;
  now?: Date;
  tryLock?: () => Promise<boolean>;
  unlock?: () => Promise<void>;
  expireWithManifest?: (manifest: InjuryRawRetentionManifest) => Promise<number>;
};

async function loadExpireCandidates(
  pool: Pool,
  retentionDays: number,
  limit: number
): Promise<InjuryRawExpireItem[]> {
  const r = await pool.query<{
    snapshot_id: string;
    pull_run_id: string;
    created_at: Date | string;
    season: string;
    partition: string;
  }>(
    `WITH bounds AS (
       SELECT
         trim(both from g.season)::int AS season,
         min((g.start_time AT TIME ZONE 'America/New_York')::date) AS start_et,
         max((g.start_time AT TIME ZONE 'America/New_York')::date) AS end_et
       FROM analytics.games g
       WHERE g.season IS NOT NULL
         AND trim(both from g.season) ~ '^[0-9]+'
         AND g.start_time IS NOT NULL
       GROUP BY 1
     )
     SELECT
       r.snapshot_id::text,
       r.pull_run_id::text,
       r.created_at,
       b.season::text AS season,
       to_char((r.created_at AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') AS partition
     FROM raw.player_injuries r
     JOIN bounds b
       ON (r.created_at AT TIME ZONE 'America/New_York')::date BETWEEN b.start_et AND b.end_et
     WHERE (r.created_at AT TIME ZONE 'America/New_York')::date
           < (now() AT TIME ZONE 'America/New_York')::date - $1::int
     ORDER BY r.snapshot_id
     LIMIT $2`,
    [retentionDays, limit]
  );

  return r.rows.map((row) => {
    const season = Number(row.season);
    const partition = row.partition;
    const entityPrefix = buildEntityPrefix('raw', season, 'raw_player_injuries');
    return {
      snapshotId: Number(row.snapshot_id),
      pullRunId: Number(row.pull_run_id),
      createdAt: new Date(row.created_at).toISOString(),
      archiveSeason: season,
      archivePartition: partition,
      archiveKey: buildPartitionKey(entityPrefix, partition),
      archiveSha256: '', // filled after archive verify readback in execute path when authorized
    };
  });
}

export async function runInjuryRawRetentionEntry(
  deps: InjuryRawRetentionDeps
): Promise<InjuryRawRetentionEntryResult> {
  const started = Date.now();
  const mode = injuryRawRetentionRunnerMode(deps.env);
  const retentionDays = resolveInjuryRawRetentionDays(deps.env.INJURY_RAW_RETENTION_DAYS);
  const rawPrefix = (deps.rawPrefix || 'raw').replace(/\/+$/, '');

  const baseMutations = { database: 0, archivesWritten: 0, archivesVerifiedExisting: 0 };

  if (mode === 'disabled') {
    return {
      status: 'disabled',
      mode,
      outcome: 'disabled',
      eligible: 0,
      protected: 0,
      expired: 0,
      mutations: baseMutations,
      durationMs: Date.now() - started,
    };
  }

  let locked = false;
  try {
    if (deps.tryLock) {
      locked = await deps.tryLock();
      if (!locked) {
        return {
          status: 'overlap',
          mode,
          outcome: 'lock_refusal',
          eligible: 0,
          protected: 0,
          expired: 0,
          reason: 'lock_refusal',
          mutations: baseMutations,
          durationMs: Date.now() - started,
        };
      }
    }

    const total = await countRawInjuriesTotal(deps.pool);
    const eligible = await countRawInjuriesEligible(deps.pool, retentionDays);
    const protectedRows = total - eligible;
    const cutoffEt = await loadInjuryCutoffEt(deps.pool, retentionDays);
    const seasons = await listSeasonsWithEligibleRawInjuries(deps.pool, retentionDays);
    const partitions = await listInjuryEligibleArchivePartitions(deps.pool, retentionDays);
    const estimatedArchiveBytes = partitions.reduce((sum, p) => sum + p.estimatedUncompressedBytes, 0);
    const avgPayload =
      partitions.length > 0
        ? Math.round(
            partitions.reduce((s, p) => s + p.estimatedUncompressedBytes / Math.max(1, p.rowCount), 0) /
              partitions.length -
              180
          )
        : 507;
    const estimatedEgressBytes = estimateInjuryNdjsonBytes(eligible, Math.max(200, avgPayload));

    if (eligible === 0) {
      return {
        status: 'planned',
        mode,
        outcome: 'no_eligible_records',
        eligible: 0,
        protected: protectedRows,
        expired: 0,
        cutoffEt,
        seasons,
        estimatedArchiveBytes: 0,
        estimatedEgressBytes: 0,
        mutations: baseMutations,
        durationMs: Date.now() - started,
      };
    }

    if (mode === 'plan') {
      return {
        status: 'planned',
        mode,
        outcome: 'planned_archival',
        eligible,
        protected: protectedRows,
        expired: 0,
        cutoffEt,
        seasons,
        estimatedArchiveBytes,
        estimatedEgressBytes,
        reason: 'plan_mode_no_writes',
        mutations: baseMutations,
        durationMs: Date.now() - started,
      };
    }

    // Execute path — fail closed without egress budget.
    const budget = resolveInjuryRawEgressBudgetBytes(deps.env);
    if (!budget.ok) {
      return {
        status: 'blocked',
        mode,
        outcome: 'egress_budget_refusal',
        eligible,
        protected: protectedRows,
        expired: 0,
        cutoffEt,
        seasons,
        estimatedArchiveBytes,
        estimatedEgressBytes,
        reason: budget.reason,
        mutations: baseMutations,
        durationMs: Date.now() - started,
      };
    }

    const coverage = await evaluateInjuryTransitionCoverage(deps.pool);
    if (!coverage.ok) {
      return {
        status: 'blocked',
        mode,
        outcome: 'coverage_blocked',
        eligible,
        protected: protectedRows,
        expired: 0,
        cutoffEt,
        seasons,
        reason: coverage.reason,
        mutations: baseMutations,
        durationMs: Date.now() - started,
      };
    }

    const maxDelete = evaluateMaxDeleteGuard({
      table: 'raw.player_injuries',
      totalRows: total,
      eligibleRows: Math.min(eligible, INJURY_RAW_EXPIRE_MAX_ROWS),
      maxPercent: 25,
      maxRows: INJURY_RAW_EXPIRE_MAX_ROWS,
      allowLargeDelete: deps.env.PRUNE_ALLOW_LARGE_DELETE === '1',
    });

    // Archive publish / verify
    const exportOk = injuryRawExportAuthorized(deps.env);
    let transferredPayloadBytes = 0;
    let archivesWritten = 0;
    let archivesVerifiedExisting = 0;
    let archiveOutcome: InjuryRawRetentionOutcome = 'archive_verified';

    const archiveGateBefore = await verifyRawInjuriesArchiveGate({
      s3: deps.archiveReader,
      rawPrefix,
      seasons,
    });

    if (!archiveGateBefore.ok) {
      if (!exportOk) {
        return {
          status: 'blocked',
          mode,
          outcome: 'export_not_authorized',
          eligible,
          protected: protectedRows,
          expired: 0,
          cutoffEt,
          seasons,
          estimatedArchiveBytes,
          estimatedEgressBytes,
          reason: `missing_archive_and_export_not_authorized:${archiveGateBefore.reason}`,
          mutations: baseMutations,
          durationMs: Date.now() - started,
        };
      }

      const published = await publishInjuryRawArchives({
        pool: deps.pool,
        store: deps.archiveStore,
        rawPrefix,
        retentionDays,
        mode: 'execute',
        egressBudgetBytes: budget.bytes,
        now: deps.now,
      });

      transferredPayloadBytes = published.transferredPayloadBytes;
      archivesWritten = published.keysWritten.filter((k) => !k.endsWith('_manifest.json')).length;
      archivesVerifiedExisting = published.keysExisting.length;

      if (published.status === 'blocked' && published.reason?.startsWith('egress_budget')) {
        return {
          status: 'blocked',
          mode,
          outcome: 'egress_budget_refusal',
          eligible,
          protected: protectedRows,
          expired: 0,
          cutoffEt,
          seasons,
          estimatedArchiveBytes,
          estimatedEgressBytes,
          transferredPayloadBytes,
          reason: published.reason,
          mutations: {
            database: 0,
            archivesWritten,
            archivesVerifiedExisting,
          },
          durationMs: Date.now() - started,
        };
      }
      if (published.status === 'budget_exhausted') {
        return {
          status: 'blocked',
          mode,
          outcome: published.reason === 'deadline_exhausted' ? 'deadline_exhaustion' : 'egress_budget_refusal',
          eligible,
          protected: protectedRows,
          expired: 0,
          cutoffEt,
          seasons,
          transferredPayloadBytes,
          reason: published.reason,
          mutations: { database: 0, archivesWritten, archivesVerifiedExisting },
          durationMs: Date.now() - started,
        };
      }
      if (published.status === 'blocked') {
        return {
          status: 'blocked',
          mode,
          outcome: 'archive_integrity_failure',
          eligible,
          protected: protectedRows,
          expired: 0,
          cutoffEt,
          seasons,
          transferredPayloadBytes,
          reason: published.reason,
          mutations: { database: 0, archivesWritten, archivesVerifiedExisting },
          durationMs: Date.now() - started,
        };
      }
      archiveOutcome = archivesWritten > 0 ? 'archive_created' : 'archive_verified';
    }

    const archiveGate = await verifyRawInjuriesArchiveGate({
      s3: deps.archiveReader,
      rawPrefix,
      seasons,
    });
    if (!archiveGate.ok) {
      return {
        status: 'blocked',
        mode,
        outcome: 'missing_archive',
        eligible,
        protected: protectedRows,
        expired: 0,
        cutoffEt,
        seasons,
        transferredPayloadBytes,
        reason: archiveGate.reason,
        mutations: { database: 0, archivesWritten, archivesVerifiedExisting },
        durationMs: Date.now() - started,
      };
    }

    if (!maxDelete.allowed) {
      return {
        status: 'blocked',
        mode,
        outcome: 'manifest_mismatch',
        eligible,
        protected: protectedRows,
        expired: 0,
        cutoffEt,
        seasons,
        reason: maxDelete.reason,
        mutations: { database: 0, archivesWritten, archivesVerifiedExisting },
        durationMs: Date.now() - started,
      };
    }

    const candidates = await loadExpireCandidates(deps.pool, retentionDays, INJURY_RAW_EXPIRE_MAX_ROWS);
    // Attach archive keys with configured raw prefix
    for (const item of candidates) {
      const entityPrefix = buildEntityPrefix(rawPrefix, item.archiveSeason, 'raw_player_injuries');
      item.archiveKey = buildPartitionKey(entityPrefix, item.archivePartition);
      item.archiveSha256 = 'verified-by-season-manifest';
    }

    const selectionSha = injuryRawSelectionSha256(candidates.map((c) => c.snapshotId));
    const scheduled = injuryRawRetentionScheduled(deps.env);
    try {
      assertInjuryRawExecuteAuthorization({
        env: deps.env,
        selectionSha256: selectionSha,
        scheduled,
      });
    } catch (err) {
      return {
        status: 'blocked',
        mode,
        outcome: 'unauthorized',
        eligible,
        protected: protectedRows,
        expired: 0,
        cutoffEt,
        seasons,
        selectionSha256: selectionSha,
        reason: err instanceof Error ? err.message : 'unauthorized',
        mutations: { database: 0, archivesWritten, archivesVerifiedExisting },
        durationMs: Date.now() - started,
      };
    }

    const manifest = buildInjuryRawRetentionManifest({
      manifestId: randomUUID(),
      createdAt: deps.now ?? new Date(),
      items: candidates,
      retentionDays,
    });
    const manifestSha = injuryRawManifestSha256(manifest);

    if (!deps.expireWithManifest) {
      return {
        status: 'blocked',
        mode,
        outcome: archiveOutcome,
        eligible,
        protected: protectedRows,
        expired: 0,
        cutoffEt,
        seasons,
        selectionSha256: selectionSha,
        manifestSha256: manifestSha,
        transferredPayloadBytes,
        reason: 'expire_executor_unconfigured',
        mutations: { database: 0, archivesWritten, archivesVerifiedExisting },
        durationMs: Date.now() - started,
      };
    }

    const deleted = await deps.expireWithManifest(manifest);
    return {
      status: 'executed',
      mode,
      outcome: 'expiration_complete',
      eligible,
      protected: protectedRows,
      expired: deleted,
      cutoffEt,
      seasons,
      selectionSha256: selectionSha,
      manifestSha256: manifestSha,
      transferredPayloadBytes,
      mutations: {
        database: deleted,
        archivesWritten,
        archivesVerifiedExisting,
      },
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const message = err instanceof InjuryRawRetentionError || err instanceof Error ? err.message : 'database_failure';
    return {
      status: 'blocked',
      mode,
      outcome: message.includes('lock') ? 'lock_refusal' : 'database_failure',
      eligible: 0,
      protected: 0,
      expired: 0,
      reason: message,
      mutations: baseMutations,
      durationMs: Date.now() - started,
    };
  } finally {
    if (locked && deps.unlock) {
      await deps.unlock();
    }
  }
}

export async function planInjuryRawRetentionMetadata(deps: {
  pool: Pool;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  total: number;
  eligible: number;
  protected: number;
  cutoffEt: string | null;
  seasons: number[];
  partitionCount: number;
  estimatedArchiveBytes: number;
  estimatedEgressBytes: number;
  candidateStats: Awaited<ReturnType<typeof loadInjuryCandidateStats>>;
}> {
  const env = deps.env ?? process.env;
  const retentionDays = resolveInjuryRawRetentionDays(env.INJURY_RAW_RETENTION_DAYS);
  const total = await countRawInjuriesTotal(deps.pool);
  const eligible = await countRawInjuriesEligible(deps.pool, retentionDays);
  const cutoffEt = await loadInjuryCutoffEt(deps.pool, retentionDays);
  const seasons = await listSeasonsWithEligibleRawInjuries(deps.pool, retentionDays);
  const partitions = await listInjuryEligibleArchivePartitions(deps.pool, retentionDays);
  const estimatedArchiveBytes = partitions.reduce((s, p) => s + p.estimatedUncompressedBytes, 0);
  const candidateStats = await loadInjuryCandidateStats(deps.pool, retentionDays);
  return {
    total,
    eligible,
    protected: total - eligible,
    cutoffEt,
    seasons,
    partitionCount: partitions.length,
    estimatedArchiveBytes,
    estimatedEgressBytes: estimatedArchiveBytes,
    candidateStats,
  };
}
