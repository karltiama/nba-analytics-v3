/**
 * Production and isolated entry for props control retention.
 * Plan never deletes and never writes cold metadata.
 * Execute publishes create-only cold records, verifies pull archives, then deletes.
 * Production execute stays unavailable until PROPS_CONTROL_RETENTION_EXECUTE=authorized
 * is set on the function environment (plan-mode deploys omit that variable).
 */
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { selectHistoricalPopulation, type HistoricalPopulation } from '@/lib/historical/props-historical-selection';
import {
  publishPropsControlMetadata,
  s3PropsControlColdStore,
  type PropsControlColdStore,
} from '@/lib/historical/props-control-metadata-archive';
import {
  PROPS_CONTROL_BATCH_LIMIT,
  PROPS_CONTROL_HOT_WINDOW_DAYS,
  propsControlMode,
  runPropsControlRetention,
  type ControlRun,
  type PropsControlPreserveReason,
} from '@/lib/historical/props-control-retention';
import {
  assertPropsControlExecuteAuthorization,
  buildPropsControlRetentionManifest,
  propsControlManifestSha256,
  propsControlSelectionSha256,
  type PropsControlRetentionManifest,
} from '@/lib/historical/props-control-retention-manifest';
import {
  assertPropsControlDatabaseIdentity,
  assertPropsControlSession,
  PROPS_CONTROL_LOCK_KEY,
  PROPS_CONTROL_RETENTION_BUCKET,
  PROPS_CONTROL_RETENTION_DEADLINE_MS,
  PROPS_CONTROL_RETENTION_PORT,
  propsControlRetentionScheduled,
  propsControlRunnerMode,
  PropsControlRetentionError,
} from '@/lib/historical/props-control-retention-production';
import { productionPropsObjectStore, type PropsObjectStore } from '@/lib/historical/props-observation-archive';

type Query = (sql: string, params?: readonly unknown[]) => Promise<{ rows: readonly Record<string, unknown>[] }>;

export const PROPS_CONTROL_ACTIVE_GAMES_SQL = `
SELECT g.game_id::text AS game_id
  FROM analytics.games g
 WHERE g.status IS DISTINCT FROM 'Final'
`.trim();

export const PROPS_CONTROL_ORPHAN_PULL_PLAN_SQL = `
SELECT old.pull_run_id::text AS pull_run_id
  FROM raw.player_prop_pull_runs old
 WHERE old.status IN ('success', 'error')
   AND old.completed_at < now() - make_interval(days => $1::int)
   AND NOT EXISTS (
     SELECT 1 FROM raw.player_prop_game_runs gr WHERE gr.pull_run_id = old.pull_run_id
   )
 ORDER BY old.completed_at
 LIMIT $2
`.trim();

export const PROPS_CONTROL_DAILY_ATTEMPT_PLAN_SQL = `
SELECT et_day::text AS et_day
  FROM raw.player_prop_daily_attempts
 WHERE et_day < ((now() AT TIME ZONE 'America/New_York')::date - $1::int)
 ORDER BY et_day
 LIMIT $2
`.trim();

export type PropsControlOwnershipEvidence = {
  gameId: string;
  population: HistoricalPopulation;
};

export type PropsControlPlanManifest = {
  eligibleRuns: ControlRun[];
  ownership: PropsControlOwnershipEvidence[];
  sourceArchiveVerification: Array<{ pullRunId: string; gameId: string; archiveKey: string | null; ok: boolean; reason?: string }>;
  expectedArchiveWorkload: number;
  expectedDeletionCounts: {
    gameRuns: number;
    orphanPullRuns: number;
    dailyAttempts: number;
  };
  parentChildDependencies: {
    gameRunKeys: Array<{ pullRunId: string; gameId: string }>;
    orphanPullRunIds: string[];
    dailyAttemptDays: string[];
  };
  exclusionReasons: Partial<Record<PropsControlPreserveReason, number>>;
};

export type PropsControlEntryResult = {
  status: 'disabled' | 'planned' | 'executed' | 'blocked' | 'unconfigured' | 'overlap';
  mode: 'disabled' | 'plan' | 'execute';
  eligible: number;
  expired: number;
  preserved: number;
  reason?: string;
  preservedReasons?: Partial<Record<PropsControlPreserveReason, number>>;
  manifest?: PropsControlPlanManifest;
  retentionManifest?: PropsControlRetentionManifest;
  retentionManifestSha256?: string;
  coldArchive?: {
    keys: string[];
    created: number;
    existed: number;
    evidence?: Array<{ pullRunId: string; gameId: string; key: string; sha256: string }>;
  };
  deletedGameRuns?: number;
  deletedOrphanPullRuns?: number;
  deletedDailyAttempts?: number;
  authorization?: 'scheduled' | 'manual';
  outcome?:
    | 'disabled'
    | 'planned'
    | 'no_eligible'
    | 'expired'
    | 'blocked_eligibility'
    | 'archive_verification_failed'
    | 'cold_archive_failed'
    | 'lock_refusal'
    | 'manifest_mismatch'
    | 'stale_manifest'
    | 'deadline_exhausted'
    | 'database_failure'
    | 'unauthorized'
    | 'external_manifest_rejected'
    | 'overlap'
    | 'unconfigured';
  lockHeld?: boolean;
  mutations: {
    database: number;
    metadataExpired: number;
    archivesModified: number;
    historicalPublicationsChanged: number;
  };
};

function eligibleIdentity(runs: readonly ControlRun[]): string {
  return runs.map((run) => `${run.pullRunId}:${run.gameId}:${run.archiveKey}:${run.completedAt}`).sort().join('|');
}

async function loadActiveGameIds(query: Query): Promise<Set<string>> {
  const result = await query(PROPS_CONTROL_ACTIVE_GAMES_SQL);
  return new Set(result.rows.map((row) => String(row.game_id)));
}

export async function resolveHistoricalOwnership(
  store: PropsObjectStore,
  gameIds: readonly string[],
): Promise<{ preserved: Set<string>; evidence: PropsControlOwnershipEvidence[] }> {
  const preserved = new Set<string>();
  const evidence: PropsControlOwnershipEvidence[] = [];
  for (const gameId of gameIds) {
    const population = await selectHistoricalPopulation(store, gameId);
    evidence.push({ gameId, population });
    if (population === 'restoration' || population === 'finalized') preserved.add(gameId);
  }
  return { preserved, evidence };
}

export async function verifyPullArchiveKeys(
  getObject: (key: string) => Promise<Buffer | null>,
  runs: readonly ControlRun[],
): Promise<{ ok: boolean; reason?: string; details: PropsControlPlanManifest['sourceArchiveVerification'] }> {
  const details: PropsControlPlanManifest['sourceArchiveVerification'] = [];
  for (const run of runs) {
    if (!run.archiveKey) {
      details.push({
        pullRunId: run.pullRunId,
        gameId: run.gameId,
        archiveKey: null,
        ok: false,
        reason: 'missing_archive_key',
      });
      continue;
    }
    try {
      const body = await getObject(run.archiveKey);
      if (!body) {
        details.push({
          pullRunId: run.pullRunId,
          gameId: run.gameId,
          archiveKey: run.archiveKey,
          ok: false,
          reason: 'missing_source_archive',
        });
        continue;
      }
      details.push({
        pullRunId: run.pullRunId,
        gameId: run.gameId,
        archiveKey: run.archiveKey,
        ok: true,
      });
    } catch (err) {
      details.push({
        pullRunId: run.pullRunId,
        gameId: run.gameId,
        archiveKey: run.archiveKey,
        ok: false,
        reason: err instanceof Error ? err.message : 'pull_archive_read_failed',
      });
    }
  }
  const failed = details.find((row) => !row.ok);
  return {
    ok: !failed,
    reason: failed?.reason,
    details,
  };
}

async function buildPlanSideEffects(
  query: Query,
  ready: readonly ControlRun[],
  days: number,
): Promise<Pick<PropsControlPlanManifest, 'expectedDeletionCounts' | 'parentChildDependencies'>> {
  const orphans = await query(PROPS_CONTROL_ORPHAN_PULL_PLAN_SQL, [days, PROPS_CONTROL_BATCH_LIMIT]);
  const daysRows = await query(PROPS_CONTROL_DAILY_ATTEMPT_PLAN_SQL, [days, PROPS_CONTROL_BATCH_LIMIT]);
  const orphanPullRunIds = orphans.rows.map((row) => String(row.pull_run_id));
  const dailyAttemptDays = daysRows.rows.map((row) => String(row.et_day));
  return {
    expectedDeletionCounts: {
      gameRuns: ready.length,
      orphanPullRuns: orphanPullRunIds.length,
      dailyAttempts: dailyAttemptDays.length,
    },
    parentChildDependencies: {
      gameRunKeys: ready.map((run) => ({ pullRunId: run.pullRunId, gameId: run.gameId })),
      orphanPullRunIds,
      dailyAttemptDays,
    },
  };
}

export function createProductionPullArchiveGetter(client: S3Client, bucket = PROPS_CONTROL_RETENTION_BUCKET) {
  if (bucket !== PROPS_CONTROL_RETENTION_BUCKET) {
    throw new PropsControlRetentionError('props control pull archive getter refuses a different bucket');
  }
  return async (key: string): Promise<Buffer | null> => {
    if (!key.startsWith('raw/') && !key.includes('/entity=player_prop_snapshots/')) {
      throw new PropsControlRetentionError('props control pull archive key is outside the snapshots prefix');
    }
    try {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!out.Body) return null;
      return Buffer.from(await out.Body.transformToByteArray());
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      const name = err instanceof Error ? err.name : '';
      if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') return null;
      throw err;
    }
  };
}

/**
 * Construct production historical + cold stores from an S3 client.
 * Callers that inject stores for tests skip this path.
 */
export function constructPropsControlObjectDeps(client: S3Client, bucket = PROPS_CONTROL_RETENTION_BUCKET): {
  historicalStore: PropsObjectStore;
  createColdStore: () => PropsControlColdStore;
  getPullArchive: (key: string) => Promise<Buffer | null>;
} {
  return {
    historicalStore: productionPropsObjectStore(client, bucket),
    createColdStore: () => s3PropsControlColdStore(client, bucket),
    getPullArchive: createProductionPullArchiveGetter(client, bucket),
  };
}

export async function runPropsControlRetentionEntry(input: {
  env?: NodeJS.ProcessEnv;
  query: Query;
  historicalStore?: PropsObjectStore;
  coldStore?: PropsControlColdStore;
  getPullArchive?: (key: string) => Promise<Buffer | null>;
  historicallyPreservedGameIds?: ReadonlySet<string>;
  activeGameIds?: ReadonlySet<string>;
  connectionString?: string;
  skipSessionAssert?: boolean;
  skipLock?: boolean;
  deadlineAt?: number;
}): Promise<PropsControlEntryResult> {
  const env = input.env ?? process.env;
  const mode = env.PROPS_CONTROL_RETENTION_TARGET === 'production'
    ? propsControlRunnerMode(env)
    : propsControlMode(env);
  const startedAt = Date.now();
  const deadlineAt = input.deadlineAt
    ?? (mode === 'execute' ? startedAt + PROPS_CONTROL_RETENTION_DEADLINE_MS : Number.POSITIVE_INFINITY);

  const emptyMutations = {
    database: 0,
    metadataExpired: 0,
    archivesModified: 0,
    historicalPublicationsChanged: 0,
  };

  if (mode === 'disabled') {
    return {
      status: 'disabled',
      mode: 'disabled',
      eligible: 0,
      expired: 0,
      preserved: 0,
      outcome: env.PROPS_CONTROL_RETENTION === 'execute' ? 'unauthorized' : 'disabled',
      mutations: emptyMutations,
    };
  }

  if (env.PROPS_CONTROL_RETENTION_TARGET === 'production') {
    if (!input.connectionString) {
      return {
        status: 'unconfigured',
        mode,
        eligible: 0,
        expired: 0,
        preserved: 0,
        reason: 'missing_connection_string',
        mutations: emptyMutations,
      };
    }
    const identity = assertPropsControlDatabaseIdentity(input.connectionString);
    if (identity.port !== PROPS_CONTROL_RETENTION_PORT) {
      throw new PropsControlRetentionError('props control requires session-mode pooler port 5432 for advisory lock affinity');
    }
    if (!input.skipSessionAssert) await assertPropsControlSession({ query: input.query });
  }

  if (mode === 'execute' && env.PROPS_CONTROL_RETENTION_EXECUTE !== 'authorized') {
    return {
      status: 'blocked',
      mode: 'execute',
      eligible: 0,
      expired: 0,
      preserved: 0,
      reason: 'unauthorized_execute',
      outcome: 'unauthorized',
      mutations: emptyMutations,
    };
  }

  let lockHeld = false;
  if (!input.skipLock) {
    const locked = await input.query('SELECT pg_try_advisory_lock($1::int) AS locked', [PROPS_CONTROL_LOCK_KEY]);
    lockHeld = locked.rows[0]?.locked === true || locked.rows[0]?.locked === 't';
    if (!lockHeld) {
      return {
        status: 'overlap',
        mode,
        eligible: 0,
        expired: 0,
        preserved: 0,
        reason: 'advisory_lock',
        outcome: 'lock_refusal',
        lockHeld: false,
        mutations: emptyMutations,
      };
    }
  }

  try {
    const activeGameIds = input.activeGameIds ?? await loadActiveGameIds(input.query);
    const days = PROPS_CONTROL_HOT_WINDOW_DAYS;

    // Plan/execute share one scan path so ownership evidence matches the batch.
    const probe = await runPropsControlRetention({
      env: { PROPS_CONTROL_RETENTION: 'plan' },
      query: input.query,
      historicallyPreservedGameIds: new Set<string>(),
      activeGameIds,
      hotWindowDays: days,
    });
    const scanned = probe.scannedRuns ?? [];
    const uniqueGames = [...new Set(scanned.map((run) => run.gameId))];

    let preservedIds = input.historicallyPreservedGameIds;
    let ownership: PropsControlOwnershipEvidence[] = [];
    if (!preservedIds) {
      if (!input.historicalStore) {
        return {
          status: 'unconfigured',
          mode,
          eligible: 0,
          expired: 0,
          preserved: 0,
          reason: 'missing_historical_store',
          lockHeld,
          mutations: emptyMutations,
        };
      }
      const resolved = await resolveHistoricalOwnership(input.historicalStore, uniqueGames);
      preservedIds = resolved.preserved;
      ownership = resolved.evidence;
    } else {
      ownership = uniqueGames.map((gameId) => ({
        gameId,
        population: preservedIds!.has(gameId) ? 'finalized' as const : 'missing' as const,
      }));
    }

    if (mode === 'plan') {
      const planned = await runPropsControlRetention({
        env: { PROPS_CONTROL_RETENTION: 'plan' },
        query: input.query,
        historicallyPreservedGameIds: preservedIds,
        activeGameIds,
        hotWindowDays: days,
      });
      const ready = planned.eligibleRuns ?? [];
      const verification = input.getPullArchive
        ? await verifyPullArchiveKeys(input.getPullArchive, ready)
        : {
          ok: true,
          details: ready.map((run) => ({
            pullRunId: run.pullRunId,
            gameId: run.gameId,
            archiveKey: run.archiveKey,
            ok: Boolean(run.archiveKey),
            reason: run.archiveKey ? undefined : 'missing_archive_key',
          })),
        };
      const side = await buildPlanSideEffects(input.query, ready, days);
      const manifest: PropsControlPlanManifest = {
        eligibleRuns: ready,
        ownership: ownership.filter((row) => ready.some((run) => run.gameId === row.gameId) || uniqueGames.includes(row.gameId)),
        sourceArchiveVerification: verification.details,
        expectedArchiveWorkload: ready.length,
        expectedDeletionCounts: side.expectedDeletionCounts,
        parentChildDependencies: side.parentChildDependencies,
        exclusionReasons: planned.preservedReasons ?? {},
      };
      return {
        status: 'planned',
        mode: 'plan',
        eligible: planned.eligible,
        expired: 0,
        preserved: planned.preserved,
        preservedReasons: planned.preservedReasons,
        manifest,
        outcome: planned.eligible === 0 ? 'no_eligible' : 'planned',
        lockHeld,
        mutations: emptyMutations,
      };
    }

    // Execute path — only when explicitly authorized; plan deploys never set this.
    if (!input.coldStore) {
      return {
        status: 'blocked',
        mode: 'execute',
        eligible: 0,
        expired: 0,
        preserved: 0,
        reason: 'metadata_archive_required',
        lockHeld,
        mutations: emptyMutations,
      };
    }
    if (!input.getPullArchive) {
      return {
        status: 'blocked',
        mode: 'execute',
        eligible: 0,
        expired: 0,
        preserved: 0,
        reason: 'pull_archive_getter_required',
        lockHeld,
        mutations: emptyMutations,
      };
    }

    const useDefiner = env.PROPS_CONTROL_RETENTION_TARGET === 'production' || env.PROPS_CONTROL_RETENTION_USE_DEFINER === '1';

    // Explicit production/canary path: authorize selection → cold archive → revalidate → atomic expire.
    if (useDefiner) {
      const planned = await runPropsControlRetention({
        env: { PROPS_CONTROL_RETENTION: 'plan' },
        query: input.query,
        historicallyPreservedGameIds: preservedIds,
        activeGameIds,
        hotWindowDays: days,
      });
      const ready = planned.eligibleRuns ?? [];
      if (ready.length === 0) {
        return {
          status: 'executed',
          mode: 'execute',
          eligible: 0,
          expired: 0,
          preserved: planned.preserved,
          preservedReasons: planned.preservedReasons,
          outcome: 'no_eligible',
          authorization: propsControlRetentionScheduled(env) ? 'scheduled' : 'manual',
          lockHeld,
          mutations: emptyMutations,
        };
      }
      if (Date.now() >= deadlineAt) {
        return {
          status: 'blocked',
          mode: 'execute',
          eligible: ready.length,
          expired: 0,
          preserved: planned.preserved,
          reason: 'deadline_exhausted',
          outcome: 'deadline_exhausted',
          lockHeld,
          mutations: emptyMutations,
        };
      }
      const verified = await verifyPullArchiveKeys(input.getPullArchive, ready);
      if (!verified.ok) {
        return {
          status: 'blocked',
          mode: 'execute',
          eligible: ready.length,
          expired: 0,
          preserved: planned.preserved,
          reason: verified.reason ?? 'pull_archive_unverified',
          outcome: 'archive_verification_failed',
          preservedReasons: planned.preservedReasons,
          lockHeld,
          mutations: emptyMutations,
        };
      }
      const side = await buildPlanSideEffects(input.query, ready, days);
      const selectionSha = propsControlSelectionSha256({
        gameRuns: ready,
        orphanPullRunIds: side.parentChildDependencies.orphanPullRunIds,
        dailyAttemptDays: side.parentChildDependencies.dailyAttemptDays,
      });
      let authorization: 'scheduled' | 'manual' = 'manual';
      if (env.PROPS_CONTROL_RETENTION_TARGET === 'production') {
        try {
          authorization = assertPropsControlExecuteAuthorization(env, selectionSha);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'manifest_authorization_failed';
          return {
            status: 'blocked',
            mode: 'execute',
            eligible: ready.length,
            expired: 0,
            preserved: planned.preserved,
            reason: message,
            outcome: message.includes('mismatch') ? 'manifest_mismatch' : 'unauthorized',
            retentionManifestSha256: selectionSha,
            lockHeld,
            mutations: emptyMutations,
          };
        }
      } else if (propsControlRetentionScheduled(env)) {
        authorization = 'scheduled';
      }

      if (Date.now() >= deadlineAt) {
        return {
          status: 'blocked',
          mode: 'execute',
          eligible: ready.length,
          expired: 0,
          preserved: planned.preserved,
          reason: 'deadline_exhausted',
          outcome: 'deadline_exhausted',
          authorization,
          lockHeld,
          mutations: emptyMutations,
        };
      }

      let coldArchive: PropsControlEntryResult['coldArchive'];
      try {
        coldArchive = await publishPropsControlMetadata(input.coldStore, ready);
      } catch (err) {
        return {
          status: 'blocked',
          mode: 'execute',
          eligible: ready.length,
          expired: 0,
          preserved: planned.preserved,
          reason: err instanceof Error ? err.message : 'cold_archive_failed',
          outcome: 'cold_archive_failed',
          authorization,
          lockHeld,
          mutations: emptyMutations,
        };
      }

      if (Date.now() >= deadlineAt) {
        return {
          status: 'blocked',
          mode: 'execute',
          eligible: ready.length,
          expired: 0,
          preserved: planned.preserved,
          reason: 'deadline_exhausted',
          outcome: 'deadline_exhausted',
          coldArchive,
          authorization,
          lockHeld,
          mutations: {
            database: 0,
            metadataExpired: 0,
            archivesModified: coldArchive.created,
            historicalPublicationsChanged: 0,
          },
        };
      }

      const refreshed = await runPropsControlRetention({
        env: { PROPS_CONTROL_RETENTION: 'plan' },
        query: input.query,
        historicallyPreservedGameIds: preservedIds,
        activeGameIds,
        hotWindowDays: days,
      });
      if (eligibleIdentity(refreshed.eligibleRuns ?? []) !== eligibleIdentity(ready)) {
        return {
          status: 'blocked',
          mode: 'execute',
          eligible: ready.length,
          expired: 0,
          preserved: planned.preserved,
          reason: 'stale_manifest',
          outcome: 'stale_manifest',
          coldArchive,
          authorization,
          lockHeld,
          mutations: {
            database: 0,
            metadataExpired: 0,
            archivesModified: coldArchive.created,
            historicalPublicationsChanged: 0,
          },
        };
      }

      const coldByPullGame = new Map(
        (coldArchive.evidence ?? []).map((row) => [`${row.pullRunId}:${row.gameId}`, { key: row.key, sha256: row.sha256 }]),
      );
      const retentionManifest = buildPropsControlRetentionManifest({
        gameRuns: ready,
        orphanPullRunIds: side.parentChildDependencies.orphanPullRunIds,
        dailyAttemptDays: side.parentChildDependencies.dailyAttemptDays,
        coldByPullGame,
      });
      const retentionManifestSha256 = propsControlManifestSha256(retentionManifest);

      try {
        const result = await input.query(
          'SELECT raw.expire_props_control_retention($1::jsonb) AS result',
          [JSON.stringify(retentionManifest)],
        );
        const payload = result.rows[0]?.result as Record<string, unknown> | string | null;
        const parsed = typeof payload === 'string' ? JSON.parse(payload) as Record<string, unknown> : payload;
        if (!parsed || typeof parsed !== 'object') throw new Error('expire_props_control_retention returned no result');
        const deletedGameRuns = Number(parsed.deleted_game_runs ?? 0);
        const deletedOrphanPullRuns = Number(parsed.deleted_orphan_pull_runs ?? 0);
        const deletedDailyAttempts = Number(parsed.deleted_daily_attempts ?? 0);
        if (deletedGameRuns !== ready.length) throw new Error('exact game-run deletion count mismatch');
        if (deletedOrphanPullRuns !== side.expectedDeletionCounts.orphanPullRuns) {
          throw new Error('exact orphan pull-run deletion count mismatch');
        }
        if (deletedDailyAttempts !== side.expectedDeletionCounts.dailyAttempts) {
          throw new Error('exact daily-attempt deletion count mismatch');
        }
        const expired = deletedGameRuns + deletedOrphanPullRuns + deletedDailyAttempts;
        return {
          status: 'executed',
          mode: 'execute',
          eligible: ready.length,
          expired,
          preserved: planned.preserved,
          preservedReasons: planned.preservedReasons,
          coldArchive,
          retentionManifest,
          retentionManifestSha256: selectionSha,
          deletedGameRuns,
          deletedOrphanPullRuns,
          deletedDailyAttempts,
          authorization,
          outcome: 'expired',
          lockHeld,
          mutations: {
            database: expired,
            metadataExpired: expired,
            archivesModified: coldArchive.created,
            historicalPublicationsChanged: 0,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'expire_failed';
        return {
          status: 'blocked',
          mode: 'execute',
          eligible: ready.length,
          expired: 0,
          preserved: planned.preserved,
          reason: message,
          outcome: message.includes('stale') || message.includes('candidate_changed')
            ? 'stale_manifest'
            : message.includes('open_acquisition') || message.includes('active_game') || message.includes('unfinalized')
              ? 'blocked_eligibility'
              : 'database_failure',
          coldArchive,
          retentionManifest,
          retentionManifestSha256,
          authorization,
          lockHeld,
          mutations: {
            database: 0,
            metadataExpired: 0,
            archivesModified: coldArchive.created,
            historicalPublicationsChanged: 0,
          },
        };
      }
    }

    let coldArchive: PropsControlEntryResult['coldArchive'];
    const executed = await runPropsControlRetention({
      env: {
        PROPS_CONTROL_RETENTION: 'execute',
        PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
      },
      query: input.query,
      historicallyPreservedGameIds: preservedIds,
      activeGameIds,
      hotWindowDays: days,
      verifyPullArchives: async (runs) => {
        const verified = await verifyPullArchiveKeys(input.getPullArchive!, runs);
        return { ok: verified.ok, reason: verified.reason };
      },
      archiveMetadata: async (runs) => {
        coldArchive = await publishPropsControlMetadata(input.coldStore!, runs);
      },
    });

    return {
      status: executed.status,
      mode: 'execute',
      eligible: executed.eligible,
      expired: executed.expired,
      preserved: executed.preserved,
      reason: executed.reason,
      preservedReasons: executed.preservedReasons,
      coldArchive,
      deletedGameRuns: executed.deletedGameRuns,
      deletedOrphanPullRuns: executed.deletedOrphanPullRuns,
      deletedDailyAttempts: executed.deletedDailyAttempts,
      lockHeld,
      mutations: {
        database: executed.expired,
        metadataExpired: executed.expired,
        archivesModified: coldArchive?.created ?? 0,
        historicalPublicationsChanged: 0,
      },
    };
  } finally {
    if (lockHeld) {
      await input.query('SELECT pg_advisory_unlock($1::int)', [PROPS_CONTROL_LOCK_KEY]);
    }
  }
}
