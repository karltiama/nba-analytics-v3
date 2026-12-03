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
  assertPropsControlDatabaseIdentity,
  assertPropsControlSession,
  PROPS_CONTROL_LOCK_KEY,
  PROPS_CONTROL_RETENTION_BUCKET,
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
  coldArchive?: { keys: string[]; created: number; existed: number };
  lockHeld?: boolean;
  mutations: {
    database: number;
    metadataExpired: number;
    archivesModified: number;
    historicalPublicationsChanged: number;
  };
};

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
}): Promise<PropsControlEntryResult> {
  const env = input.env ?? process.env;
  const mode = env.PROPS_CONTROL_RETENTION_TARGET === 'production'
    ? propsControlRunnerMode(env)
    : propsControlMode(env);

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
    assertPropsControlDatabaseIdentity(input.connectionString);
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

    let coldArchive: { keys: string[]; created: number; existed: number } | undefined;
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
