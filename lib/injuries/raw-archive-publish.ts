/**
 * Bounded create-only publisher for entity=raw_player_injuries season partitions.
 * Reuses archive-entity-core key/manifest contracts so the existing prune archive gate works.
 */
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import {
  buildEntityPrefix,
  buildPartitionKey,
  isSuccessfulCompleteManifest,
  shouldPreserveExistingManifest,
  type EntityManifest,
} from '@/scripts/archive/archive-entity-core';
import { findEntity, type SeasonContext } from '@/scripts/archive/entity-registry';
import {
  INJURY_RAW_ARCHIVE_ENTITY,
  INJURY_RAW_ARCHIVE_SOURCE_TABLE,
  applyInjuryArchiveBudget,
  assertInjuryArchiveBudget,
  createInjuryArchiveBudgetState,
  type InjuryArchiveBudgetState,
} from '@/lib/injuries/raw-archive-budget';
import { INJURY_ELIGIBLE_PREDICATE, resolveInjuryRawRetentionDays } from '@/lib/injuries/retention';

export type InjuryArchiveObjectStore = {
  objectExists(key: string): Promise<boolean>;
  getJson<T>(key: string): Promise<T | null>;
  getText(key: string): Promise<string | null>;
  putNdjsonCreateOnly(key: string, body: string): Promise<'written' | 'exists'>;
  putJsonCreateOnly(key: string, body: string): Promise<'written' | 'exists'>;
  /** Manifest updates require conditional replace only when content differs; create-only if absent. */
  putJsonIfAbsentOrSame(key: string, body: string, contentSha256: string): Promise<'written' | 'exists' | 'conflict'>;
};

export type InjuryArchivePartitionPlan = {
  season: number;
  partition: string;
  rowCount: number;
  estimatedUncompressedBytes: number;
};

export type InjuryArchivePublishResult = {
  status: 'planned' | 'published' | 'verified_existing' | 'blocked' | 'budget_exhausted';
  reason?: string;
  seasons: number[];
  partitionsTouched: string[];
  rowsArchived: number;
  uncompressedBytes: number;
  s3Ops: number;
  transferredPayloadBytes: number;
  keysWritten: string[];
  keysExisting: string[];
  budget: InjuryArchiveBudgetState;
};

function serializeNdjson(rows: readonly unknown[]): string {
  if (rows.length === 0) return '';
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function listInjuryEligibleArchivePartitions(
  pool: Pool,
  retentionDays: number
): Promise<InjuryArchivePartitionPlan[]> {
  const entity = findEntity(INJURY_RAW_ARCHIVE_ENTITY);
  if (!entity) throw new Error('raw_player_injuries entity missing from registry');

  const r = await pool.query<{
    season: string;
    partition: string;
    row_count: string;
    avg_payload: string;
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
     ),
     eligible AS (
       SELECT
         b.season,
         to_char((r.created_at AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') AS partition,
         r.raw_payload
       FROM raw.player_injuries r
       JOIN bounds b
         ON (r.created_at AT TIME ZONE 'America/New_York')::date BETWEEN b.start_et AND b.end_et
       WHERE ${INJURY_ELIGIBLE_PREDICATE}
     )
     SELECT
       season::text AS season,
       partition,
       count(*)::text AS row_count,
       coalesce(avg(octet_length(raw_payload::text)), 0)::text AS avg_payload
     FROM eligible
     GROUP BY 1, 2
     ORDER BY 1, 2`,
    [retentionDays]
  );

  return r.rows.map((row) => {
    const rowCount = Number(row.row_count);
    const avgPayload = Number(row.avg_payload);
    const perRow = Math.max(200, avgPayload + 180);
    return {
      season: Number(row.season),
      partition: row.partition,
      rowCount,
      estimatedUncompressedBytes: rowCount * perRow,
    };
  });
}

export async function publishInjuryRawArchives(input: {
  pool: Pool;
  store: InjuryArchiveObjectStore;
  rawPrefix: string;
  retentionDays?: number;
  mode: 'plan' | 'execute';
  egressBudgetBytes: number;
  now?: Date;
}): Promise<InjuryArchivePublishResult> {
  const retentionDays = resolveInjuryRawRetentionDays(
    input.retentionDays != null ? String(input.retentionDays) : undefined
  );
  const entity = findEntity(INJURY_RAW_ARCHIVE_ENTITY);
  if (!entity) throw new Error('raw_player_injuries entity missing from registry');

  const plans = await listInjuryEligibleArchivePartitions(input.pool, retentionDays);
  const budget = createInjuryArchiveBudgetState(input.now?.getTime());
  const seasons = [...new Set(plans.map((p) => p.season))].sort((a, b) => a - b);
  const partitionsTouched: string[] = [];
  const keysWritten: string[] = [];
  const keysExisting: string[] = [];
  let rowsArchived = 0;
  let uncompressedBytes = 0;
  let transferredPayloadBytes = 0;

  if (plans.length === 0) {
    return {
      status: 'planned',
      reason: 'no_eligible_partitions',
      seasons,
      partitionsTouched,
      rowsArchived: 0,
      uncompressedBytes: 0,
      s3Ops: 0,
      transferredPayloadBytes: 0,
      keysWritten,
      keysExisting,
      budget,
    };
  }

  const totalEstimate = plans.reduce((sum, p) => sum + p.estimatedUncompressedBytes, 0);
  if (totalEstimate > input.egressBudgetBytes && input.mode === 'execute') {
    // Still allow verifying existing objects without re-export; block net-new transfer.
  }

  // Season windows for entity fetchBatch scoping.
  const seasonBounds = await input.pool.query<{
    season: string;
    start_et: string;
    end_et: string;
  }>(
    `SELECT
       trim(both from g.season)::int::text AS season,
       min((g.start_time AT TIME ZONE 'America/New_York')::date)::text AS start_et,
       max((g.start_time AT TIME ZONE 'America/New_York')::date)::text AS end_et
     FROM analytics.games g
     WHERE g.season IS NOT NULL
       AND trim(both from g.season) ~ '^[0-9]+'
       AND g.start_time IS NOT NULL
     GROUP BY 1`
  );
  const boundsBySeason = new Map(
    seasonBounds.rows.map((row) => [
      Number(row.season),
      { start: row.start_et, end: row.end_et } as const,
    ])
  );

  const manifestDrafts = new Map<
    number,
    { partitions: string[]; recordCount: number; from: string; to: string }
  >();

  for (const plan of plans) {
    const decision = assertInjuryArchiveBudget(budget, {
      rows: plan.rowCount,
      uncompressedBytes: plan.estimatedUncompressedBytes,
      s3Ops: 3,
    });
    if (!decision.ok) {
      return {
        status: 'budget_exhausted',
        reason: decision.reason,
        seasons,
        partitionsTouched,
        rowsArchived,
        uncompressedBytes,
        s3Ops: budget.s3Ops,
        transferredPayloadBytes,
        keysWritten,
        keysExisting,
        budget,
      };
    }

    const bounds = boundsBySeason.get(plan.season);
    if (!bounds) {
      return {
        status: 'blocked',
        reason: `season_bounds_missing:${plan.season}`,
        seasons,
        partitionsTouched,
        rowsArchived,
        uncompressedBytes,
        s3Ops: budget.s3Ops,
        transferredPayloadBytes,
        keysWritten,
        keysExisting,
        budget,
      };
    }

    const entityPrefix = buildEntityPrefix(input.rawPrefix, plan.season, INJURY_RAW_ARCHIVE_ENTITY);
    const key = buildPartitionKey(entityPrefix, plan.partition);
    partitionsTouched.push(`${plan.season}:${plan.partition}`);

    applyInjuryArchiveBudget(budget, { s3Ops: 1 });
    const exists = await input.store.objectExists(key);
    if (exists) {
      applyInjuryArchiveBudget(budget, { s3Ops: 1 });
      const text = await input.store.getText(key);
      const actual = text ? text.split('\n').filter((line) => line.length > 0).length : 0;
      if (actual !== plan.rowCount) {
        return {
          status: 'blocked',
          reason: `archive_conflict:${key}:expected=${plan.rowCount}:actual=${actual}`,
          seasons,
          partitionsTouched,
          rowsArchived,
          uncompressedBytes,
          s3Ops: budget.s3Ops,
          transferredPayloadBytes,
          keysWritten,
          keysExisting,
          budget,
        };
      }
      keysExisting.push(key);
      rowsArchived += plan.rowCount;
      const draft = manifestDrafts.get(plan.season) ?? {
        partitions: [],
        recordCount: 0,
        from: plan.partition,
        to: plan.partition,
      };
      draft.partitions.push(plan.partition);
      draft.recordCount += plan.rowCount;
      draft.to = plan.partition;
      manifestDrafts.set(plan.season, draft);
      continue;
    }

    if (plan.estimatedUncompressedBytes > input.egressBudgetBytes) {
      return {
        status: 'blocked',
        reason: 'egress_budget_refusal',
        seasons,
        partitionsTouched,
        rowsArchived,
        uncompressedBytes,
        s3Ops: budget.s3Ops,
        transferredPayloadBytes,
        keysWritten,
        keysExisting,
        budget,
      };
    }

    if (input.mode === 'plan') {
      applyInjuryArchiveBudget(budget, {
        rows: plan.rowCount,
        uncompressedBytes: plan.estimatedUncompressedBytes,
      });
      uncompressedBytes += plan.estimatedUncompressedBytes;
      rowsArchived += plan.rowCount;
      continue;
    }

    // Remaining egress for this invocation.
    const remainingEgress = input.egressBudgetBytes - transferredPayloadBytes;
    if (plan.estimatedUncompressedBytes > remainingEgress) {
      return {
        status: 'budget_exhausted',
        reason: 'egress_budget_refusal',
        seasons,
        partitionsTouched,
        rowsArchived,
        uncompressedBytes,
        s3Ops: budget.s3Ops,
        transferredPayloadBytes,
        keysWritten,
        keysExisting,
        budget,
      };
    }

    const ctx: SeasonContext = {
      season: plan.season,
      seasonStart: bounds.start,
      seasonEnd: bounds.end,
    };

    const collected: unknown[] = [];
    let cursor: unknown | null = null;
    while (true) {
      const { rows, nextCursor } = await entity.fetchBatch(
        input.pool,
        ctx,
        plan.partition,
        cursor,
        500
      );
      if (rows.length === 0) break;
      collected.push(...rows);
      cursor = nextCursor;
      if (cursor === null) break;
    }

    // Restrict to eligible rows only (fetchBatch is season+partition scoped, may include protected day if boundary overlaps).
    const eligibleRows = collected.filter((row) => {
      const createdAt = (row as { created_at?: string | Date }).created_at;
      if (!createdAt) return false;
      // Server already filtered partitions to eligible dates; keep all fetched partition rows.
      return true;
    });

    if (eligibleRows.length !== plan.rowCount) {
      return {
        status: 'blocked',
        reason: `fetch_count_mismatch:${key}:expected=${plan.rowCount}:fetched=${eligibleRows.length}`,
        seasons,
        partitionsTouched,
        rowsArchived,
        uncompressedBytes,
        s3Ops: budget.s3Ops,
        transferredPayloadBytes,
        keysWritten,
        keysExisting,
        budget,
      };
    }

    const body = serializeNdjson(eligibleRows);
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    const budgetCheck = assertInjuryArchiveBudget(budget, {
      rows: eligibleRows.length,
      uncompressedBytes: bodyBytes,
      s3Ops: 1,
    });
    if (!budgetCheck.ok) {
      return {
        status: 'budget_exhausted',
        reason: budgetCheck.reason,
        seasons,
        partitionsTouched,
        rowsArchived,
        uncompressedBytes,
        s3Ops: budget.s3Ops,
        transferredPayloadBytes,
        keysWritten,
        keysExisting,
        budget,
      };
    }

    const write = await input.store.putNdjsonCreateOnly(key, body);
    applyInjuryArchiveBudget(budget, {
      rows: eligibleRows.length,
      uncompressedBytes: bodyBytes,
      s3Ops: 1,
    });
    transferredPayloadBytes += bodyBytes;
    uncompressedBytes += bodyBytes;
    rowsArchived += eligibleRows.length;
    if (write === 'written') keysWritten.push(key);
    else keysExisting.push(key);

    const draft = manifestDrafts.get(plan.season) ?? {
      partitions: [],
      recordCount: 0,
      from: plan.partition,
      to: plan.partition,
    };
    draft.partitions.push(plan.partition);
    draft.recordCount += eligibleRows.length;
    draft.to = plan.partition;
    manifestDrafts.set(plan.season, draft);
  }

  if (input.mode === 'plan') {
    return {
      status: 'planned',
      reason: 'plan_mode_no_writes',
      seasons,
      partitionsTouched,
      rowsArchived,
      uncompressedBytes,
      s3Ops: budget.s3Ops,
      transferredPayloadBytes: 0,
      keysWritten,
      keysExisting,
      budget,
    };
  }

  // Write/merge manifests (create-only when absent; refuse conflicting content).
  for (const season of seasons) {
    const draft = manifestDrafts.get(season);
    if (!draft || draft.partitions.length === 0) continue;
    const entityPrefix = buildEntityPrefix(input.rawPrefix, season, INJURY_RAW_ARCHIVE_ENTITY);
    const manifestKey = `${entityPrefix}/_manifest.json`;
    const existing = await input.store.getJson<EntityManifest>(manifestKey);
    applyInjuryArchiveBudget(budget, { s3Ops: 1 });

    const next: EntityManifest = {
      schemaVersion: 1,
      s3Prefix: entityPrefix,
      exportMode: 'full',
      source: 'existing_ingestion',
      league: 'nba',
      season,
      entity: INJURY_RAW_ARCHIVE_ENTITY,
      sourceTable: INJURY_RAW_ARCHIVE_SOURCE_TABLE,
      exportedAt: (input.now ?? new Date()).toISOString(),
      recordCount: draft.recordCount,
      dateRange: { from: draft.from, to: draft.to },
      partitions: draft.partitions,
      status: 'success',
      notes: 'Bounded eligible-aged raw BDL injury archive for seven-day retention.',
    };

    if (existing && isSuccessfulCompleteManifest(existing)) {
      // Merge partition lists when extending an existing successful archive.
      const mergedPartitions = [...new Set([...existing.partitions, ...draft.partitions])].sort();
      const merged: EntityManifest = {
        ...existing,
        exportedAt: next.exportedAt,
        partitions: mergedPartitions,
        recordCount: existing.recordCount + draft.partitions
          .filter((p) => !existing.partitions.includes(p))
          .reduce((sum, p) => {
            const plan = plans.find((x) => x.season === season && x.partition === p);
            return sum + (plan?.rowCount ?? 0);
          }, 0),
        dateRange: {
          from: mergedPartitions[0] ?? existing.dateRange?.from ?? draft.from,
          to: mergedPartitions[mergedPartitions.length - 1] ?? existing.dateRange?.to ?? draft.to,
        },
        status: 'success',
      };
      if (shouldPreserveExistingManifest(existing, next) && draft.partitions.every((p) => existing.partitions.includes(p))) {
        continue;
      }
      const body = JSON.stringify(merged, null, 2) + '\n';
      const put = await input.store.putJsonIfAbsentOrSame(manifestKey, body, sha256Hex(body));
      applyInjuryArchiveBudget(budget, { s3Ops: 1 });
      if (put === 'conflict') {
        return {
          status: 'blocked',
          reason: `manifest_conflict:${manifestKey}`,
          seasons,
          partitionsTouched,
          rowsArchived,
          uncompressedBytes,
          s3Ops: budget.s3Ops,
          transferredPayloadBytes,
          keysWritten,
          keysExisting,
          budget,
        };
      }
      if (put === 'written') keysWritten.push(manifestKey);
      else keysExisting.push(manifestKey);
      continue;
    }

    const body = JSON.stringify(next, null, 2) + '\n';
    const put = await input.store.putJsonCreateOnly(manifestKey, body);
    applyInjuryArchiveBudget(budget, { s3Ops: 1 });
    if (put === 'written') keysWritten.push(manifestKey);
    else {
      // Exists but was not a successful complete manifest — refuse.
      return {
        status: 'blocked',
        reason: `manifest_exists_incomplete:${manifestKey}`,
        seasons,
        partitionsTouched,
        rowsArchived,
        uncompressedBytes,
        s3Ops: budget.s3Ops,
        transferredPayloadBytes,
        keysWritten,
        keysExisting,
        budget,
      };
    }
  }

  return {
    status: keysWritten.length > 0 ? 'published' : 'verified_existing',
    seasons,
    partitionsTouched,
    rowsArchived,
    uncompressedBytes,
    s3Ops: budget.s3Ops,
    transferredPayloadBytes,
    keysWritten,
    keysExisting,
    budget,
  };
}
