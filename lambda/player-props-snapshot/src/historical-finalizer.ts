/**
 * Historical finalization entry.
 * Disabled unless HISTORICAL_FINALIZER=enabled and the target is the isolated store.
 * Production hosts are refused. The enabled path discovers Final games from control
 * metadata and reads each pull by its stored archive key.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { selectHistoricalPopulation, type HistoricalPopulation } from '@/lib/historical/props-historical-selection';
import { finalizeHistoricalGame, type ArchivedPull, type FinalizationStatus } from '@/lib/historical/props-lifecycle';
import { productionPropsObjectStore, PropsArchiveError, s3PropsObjectStore, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { readRestoration } from '@/lib/historical/props-source-archive';
import { readResearchArtifact } from '@/lib/historical/props-research-archive';
import type { ResearchGame } from '@/lib/historical/props-research';
import { verifyStoredArchive, type ArchivePutStore } from './player-prop-snapshot-archive';

/** A full NBA slate is 15 games, so one daily pass can clear a whole night. */
const MAX_GAMES = 15;
const LOCK_KEY = 874210;
export const FINALIZER_PUBLICATION_CAP = MAX_GAMES;
export const FINALIZER_CANDIDATE_CAP = 40;
/** Games carry ~5 pulls each; 15 games need 75 reads, with room for a retry pull. */
export const FINALIZER_ARCHIVE_READ_CAP = 100;
export const FINALIZER_DAILY_LOOKBACK_HOURS = 48;

export type FinalizerMode = 'daily' | 'backlog';

export type FinalizerGameResult = {
  gameId: string;
  status: FinalizationStatus | 'already_finalized' | 'late_observation' | 'retry_owned' | 'publication_cap';
  reason: string;
};

export function parseFinalizerEvent(
  event: unknown
): { gameId?: string; mode: FinalizerMode; connectivityProbe?: false } | { connectivityProbe: true } | { error: string } {
  if (event == null) return { mode: 'daily' };
  if (typeof event !== 'object') return { error: 'finalizer event is invalid' };
  const body = event as { gameId?: unknown; mode?: unknown; connectivityProbe?: unknown };
  if (body.connectivityProbe === true) {
    if (body.gameId != null || body.mode != null) return { error: 'connectivity probe does not take game id or scan mode' };
    return { connectivityProbe: true };
  }
  let gameId: string | undefined;
  if (body.gameId != null && body.gameId !== '') {
    if (typeof body.gameId !== 'string' || !/^[0-9]+$/.test(body.gameId)) return { error: 'game id is invalid' };
    gameId = body.gameId;
  }
  if (body.mode != null && body.mode !== 'daily' && body.mode !== 'backlog') return { error: 'finalizer mode is invalid' };
  if (gameId && body.mode != null) return { error: 'game id execution does not take a scan mode' };
  return { gameId, mode: body.mode === 'backlog' ? 'backlog' : 'daily' };
}

type QueryClient = {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
};

export async function runHistoricalFinalizer(input: {
  env?: NodeJS.ProcessEnv;
  game?: ResearchGame;
  requiredPullIds?: string[];
  pulls?: ArchivedPull[];
  observationStore?: PropsObjectStore;
  researchStore?: PropsObjectStore;
}): Promise<{ status: string; processed: number }> {
  const env = input.env ?? process.env;
  if (env.HISTORICAL_FINALIZER !== 'dry_run') return { status: 'disabled', processed: 0 };
  if (!input.game || !input.requiredPullIds || !input.pulls || !input.observationStore || !input.researchStore) {
    return { status: 'disabled', processed: 0 };
  }
  const gate = await classifyFinalizerPopulation(input.researchStore, input.game.gameId);
  if (gate === 'restoration') return { status: 'already_preserved', processed: 1 };
  if (gate === 'conflict') return { status: 'conflict', processed: 1 };
  if (gate === 'finalized') return { status: 'already_finalized', processed: 1 };
  if (gate !== 'missing') return { status: 'failed', processed: 1 };
  const result = await finalizeHistoricalGame({
    game: input.game,
    requiredPullIds: input.requiredPullIds,
    pulls: input.pulls,
    observationStore: input.observationStore,
    researchStore: input.researchStore,
  });
  return { status: result.status, processed: 1 };
}

export const PRODUCTION_FINALIZER_BUCKET = 'nba-analytics-data-260029269390';

export function finalizerTarget(env: NodeJS.ProcessEnv = process.env): 'disabled' | 'isolated' | 'production' | 'refused' {
  if (env.HISTORICAL_FINALIZER !== 'enabled') return 'disabled';
  if (env.HISTORICAL_FINALIZER_TARGET === 'isolated') return 'isolated';
  if (env.HISTORICAL_FINALIZER_TARGET === 'production') {
    return env.HISTORICAL_FINALIZER_EXECUTE === 'authorized' ? 'production' : 'disabled';
  }
  return 'refused';
}

/** Pooler usernames are `court_context_finalizer_read.<project>`. Any other role is refused. */
export function finalizerDatabaseUserIsReadRole(username: string): boolean {
  return username === 'court_context_finalizer_read' || /^court_context_finalizer_read\.[a-z0-9]+$/.test(username);
}

/**
 * Advisory locks must survive across statements on one backend session.
 * Supabase transaction pooling (port 6543) does not provide that affinity.
 */
export function finalizerConnectionSupportsSessionLocks(connectionString: string): boolean {
  try {
    const port = Number(new URL(connectionString).port || 5432);
    return Number.isFinite(port) && port !== 6543;
  } catch {
    return false;
  }
}

export type FinalizerDbStage =
  | 'connect'
  | 'authenticate'
  | 'session_init'
  | 'lock_acquire'
  | 'candidate_query'
  | 'cleanup';

export function assertProductionFinalizerEnv(env: NodeJS.ProcessEnv = process.env): { connectionString: string; bucket: string } {
  if (finalizerTarget(env) !== 'production') throw new Error('production finalizer execution is not authorized');
  if (env.HISTORICAL_FINALIZER_ENDPOINT) throw new Error('production finalizer refuses a custom endpoint');
  if (env.HISTORICAL_FINALIZER_BUCKET !== PRODUCTION_FINALIZER_BUCKET) throw new Error('production finalizer refuses a different bucket');
  const connectionString = (env.SUPABASE_DB_URL ?? '').trim();
  if (!connectionString) throw new Error('production finalizer database is not configured');
  let databaseUser = '';
  try {
    databaseUser = decodeURIComponent(new URL(connectionString).username);
  } catch {
    databaseUser = '';
  }
  if (!finalizerDatabaseUserIsReadRole(databaseUser)) {
    throw new Error('production finalizer database identity is not the read role');
  }
  if (!finalizerConnectionSupportsSessionLocks(connectionString)) {
    throw new Error('production finalizer requires a session-mode database endpoint for advisory locks');
  }
  if (/supabase|amazonaws|pooler/i.test(env.HISTORICAL_FINALIZER_ENDPOINT ?? '')) {
    throw new Error('production finalizer refuses a custom endpoint');
  }
  return { connectionString, bucket: PRODUCTION_FINALIZER_BUCKET };
}

function productionFinalizerClient(connectionString: string): pg.Client {
  return new pg.Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    ssl: connectionString.includes('supabase.co') || connectionString.includes('pooler.supabase.com')
      ? { rejectUnauthorized: false }
      : undefined,
  });
}

function dbStageError(stage: FinalizerDbStage, err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`finalizer database failed at ${stage}: ${message}`);
}

export async function executeHistoricalFinalizer(input: {
  query: QueryClient;
  archiveStore: ArchivePutStore;
  observationStore: PropsObjectStore;
  researchStore: PropsObjectStore;
  maxGames?: number;
  gameId?: string;
  mode?: FinalizerMode;
  now?: Date;
  maxCandidates?: number;
  maxArchiveReads?: number;
}): Promise<{
  status: 'completed';
  processed: number;
  results: FinalizerGameResult[];
  budgets: { candidates: number; queries: number; archiveReads: number; publications: number };
}> {
  const publicationCap = Math.min(Math.max(input.maxGames ?? 1, 1), FINALIZER_PUBLICATION_CAP);
  const candidateCap = input.gameId ? 1 : Math.min(Math.max(input.maxCandidates ?? FINALIZER_CANDIDATE_CAP, 1), FINALIZER_CANDIDATE_CAP);
  const archiveReadCap = Math.min(Math.max(input.maxArchiveReads ?? FINALIZER_ARCHIVE_READ_CAP, 1), FINALIZER_ARCHIVE_READ_CAP);
  const budgets = { candidates: 0, queries: 0, archiveReads: 0, publications: 0 };
  const counted: QueryClient = {
    query: async (sql, params) => {
      budgets.queries += 1;
      return input.query.query(sql, params);
    },
  };
  const locked = await counted.query('SELECT pg_try_advisory_lock($1::int) AS locked', [LOCK_KEY]);
  if (locked.rows[0]?.locked !== true) {
    await counted.query('SELECT pg_advisory_unlock($1::int)', [LOCK_KEY]);
    return { status: 'completed', processed: 0, results: [{ gameId: '*', status: 'retry_owned', reason: 'advisory_lock' }], budgets };
  }
  try {
    const games = await discoverGames(counted, {
      gameId: input.gameId,
      mode: input.mode ?? 'daily',
      now: input.now ?? new Date(),
      candidateCap,
    });
    const results: FinalizerGameResult[] = [];
    if (input.gameId && games.rows.length === 0) {
      results.push({ gameId: input.gameId, status: 'ineligible', reason: 'unknown_game' });
    }
    for (const game of games.rows) {
      if (budgets.candidates >= candidateCap) break;
      budgets.candidates += 1;
      const gameId = String(game.game_id);
      if (input.gameId && gameId !== input.gameId) continue;
      const statusText = game.status == null ? '' : String(game.status);
      if (statusText !== 'Final') {
        results.push({ gameId, status: 'ineligible', reason: 'not_final' });
        continue;
      }
      const researchGame: ResearchGame = {
        gameId,
        season: String(game.season),
        startTime: game.start_time == null ? '' : new Date(String(game.start_time)).toISOString(),
        status: 'Final',
      };
      const gate = await classifyFinalizerPopulation(input.researchStore, gameId);
      if (gate === 'restoration') {
        results.push({ gameId, status: 'already_preserved', reason: 'restoration_owned' });
        continue;
      }
      if (gate === 'conflict') {
        results.push({ gameId, status: 'conflict', reason: 'publication_ownership' });
        continue;
      }
      if (gate === 'denied' || gate === 'corrupt') {
        results.push({ gameId, status: 'failed', reason: gate });
        continue;
      }
      if (gate === 'finalized') {
        const existing = await readPublishedResearch(input.researchStore, gameId);
        if (existing === 'denied' || existing === 'corrupt' || existing === 'missing') {
          results.push({ gameId, status: 'failed', reason: existing === 'missing' ? 'missing_research' : existing });
          continue;
        }
        const runs = await loadRuns(counted, gameId);
        const late = runs.some((run) => run.completedAt != null && run.completedAt > existing.materializedAt);
        results.push({ gameId, status: late ? 'late_observation' : 'already_finalized', reason: late ? 'late_observation' : 'already_finalized' });
        continue;
      }
      const runs = await loadRuns(counted, gameId);
      const blocked = blockedBeforeArchiveRead(runs);
      if (blocked) {
        results.push({ gameId, status: blocked, reason: blocked });
        continue;
      }
      if (budgets.publications >= publicationCap) {
        results.push({ gameId, status: 'publication_cap', reason: 'publication_cap' });
        continue;
      }
      const archivedReads = runs.filter((run) => run.archiveStatus === 'archived' && run.archiveKey).length;
      if (budgets.archiveReads + archivedReads > archiveReadCap) {
        results.push({ gameId, status: 'failed', reason: 'archive_read_budget' });
        break;
      }
      const pulls = await pullsFromRuns(input.archiveStore, runs, budgets);
      const required = pulls.filter((pull) => pull.coverage !== 'post_tip').map((pull) => pull.pullRunId);
      try {
        const finalized = await finalizeHistoricalGame({
          game: researchGame,
          requiredPullIds: required,
          pulls,
          observationStore: input.observationStore,
          researchStore: input.researchStore,
        });
        if (finalized.status === 'complete') budgets.publications += 1;
        results.push({ gameId, status: finalized.status, reason: finalized.status === 'complete' ? 'published' : finalized.status });
      } catch (err) {
        if (err instanceof PropsArchiveError && err.code === 'conflict') {
          results.push({ gameId, status: 'conflict', reason: 'immutable_archive' });
          continue;
        }
        // One game's data problem must not stop the rest of the slate. Infrastructure
        // errors (S3, database) still throw so the run is retried as a whole.
        const gameProblem = finalizerGameProblem(err);
        if (gameProblem) {
          results.push({ gameId, status: 'failed', reason: gameProblem });
          continue;
        }
        throw err;
      }
    }
    return { status: 'completed', processed: budgets.publications, results, budgets };
  } finally {
    await counted.query('SELECT pg_advisory_unlock($1::int)', [LOCK_KEY]);
  }
}

/**
 * Errors that describe one game's archive content rather than the environment.
 * sortObservations and research encoding raise plain Errors for caps and shape.
 */
export function finalizerGameProblem(err: unknown): string | null {
  if (err instanceof PropsArchiveError) {
    // missing / not_covered can mean an S3 permission or read problem: let those throw.
    if (err.code === 'too_large' || err.code === 'incomplete' || err.code === 'corrupt' || err.code === 'unsupported_schema') {
      return err.code === 'too_large' ? 'too_large' : `archive_${err.code}`;
    }
    return null;
  }
  if (!(err instanceof Error)) return null;
  if (/exceeds the (archive|output|object) cap/.test(err.message)) return 'too_large';
  if (/^observation (id is duplicated|clock is missing observed_at)|^observed_at without a clock/.test(err.message)) {
    return 'invalid_observation';
  }
  return null;
}

async function discoverGames(
  query: QueryClient,
  input: { gameId?: string; mode: FinalizerMode; now: Date; candidateCap: number },
): Promise<{ rows: readonly Record<string, unknown>[] }> {
  if (input.gameId) {
    return query.query(
      `SELECT g.game_id, g.season, g.start_time, g.status
         FROM analytics.games g
        WHERE g.game_id = $1`,
      [input.gameId],
    );
  }
  const cutoff = new Date(input.now.getTime() - FINALIZER_DAILY_LOOKBACK_HOURS * 60 * 60 * 1000).toISOString();
  if (input.mode === 'backlog') {
    return query.query(
      `SELECT g.game_id, g.season, g.start_time, g.status
         FROM analytics.games g
        WHERE g.status = 'Final'
          AND g.start_time < $1::timestamptz
          AND EXISTS (SELECT 1 FROM raw.player_prop_game_runs gr WHERE gr.game_id = g.game_id)
          AND NOT EXISTS (
            SELECT 1 FROM raw.player_prop_game_runs pending
             WHERE pending.game_id = g.game_id
               AND (pending.archive_status IS DISTINCT FROM 'archived' OR pending.status IS DISTINCT FROM 'success')
          )
          AND EXISTS (
            SELECT 1 FROM raw.player_prop_game_runs closing
             WHERE closing.game_id = g.game_id
               AND closing.universe = 'closing'
               AND closing.archive_status = 'archived'
          )
        ORDER BY g.start_time ASC NULLS LAST, g.game_id
        LIMIT $2`,
      [cutoff, input.candidateCap],
    );
  }
  return query.query(
    `SELECT g.game_id, g.season, g.start_time, g.status
       FROM analytics.games g
      WHERE g.status = 'Final'
        AND g.start_time >= $1::timestamptz
        AND EXISTS (SELECT 1 FROM raw.player_prop_game_runs gr WHERE gr.game_id = g.game_id)
      ORDER BY g.start_time DESC NULLS LAST, g.game_id
      LIMIT $2`,
    [cutoff, input.candidateCap],
  );
}

function blockedBeforeArchiveRead(runs: Awaited<ReturnType<typeof loadRuns>>): FinalizationStatus | null {
  if (runs.length === 0) return 'incomplete';
  if (runs.some((run) => run.archiveStatus === 'pending' || run.status === 'started')) return 'pending';
  if (runs.some((run) => run.archiveStatus !== 'archived' || !run.archiveKey)) return 'incomplete';
  if (!runs.some((run) => run.universe === 'closing')) return 'missing_close';
  return null;
}

async function classifyFinalizerPopulation(store: PropsObjectStore, gameId: string): Promise<HistoricalPopulation> {
  const population = await selectHistoricalPopulation(store, gameId);
  if (population !== 'restoration') return population;
  try {
    await readRestoration(store, gameId);
    return 'restoration';
  } catch (err) {
    if (err instanceof PropsArchiveError) return 'corrupt';
    throw err;
  }
}

async function readPublishedResearch(
  store: PropsObjectStore,
  gameId: string,
): Promise<{ materializedAt: string } | 'missing' | 'denied' | 'corrupt'> {
  try {
    const existing = await readResearchArtifact(store, gameId);
    return { materializedAt: existing.artifact.materializedAt };
  } catch (err) {
    if (err instanceof PropsArchiveError && err.code === 'missing') return 'missing';
    if (err instanceof PropsArchiveError && err.code === 'not_covered') return 'denied';
    if (err instanceof PropsArchiveError) return 'corrupt';
    throw err;
  }
}

async function loadRuns(query: QueryClient, gameId: string): Promise<Array<{ pullRunId: string; status: string; archiveStatus: string; archiveKey: string | null; completedAt: string | null; universe: ArchivedPull['universe'] }>> {
  const runs = await query.query(
    `SELECT pull_run_id::text, status, archive_status, archive_key, completed_at, universe
       FROM raw.player_prop_game_runs
      WHERE game_id = $1
      ORDER BY pull_run_id`,
    [gameId],
  );
  return runs.rows.map((row) => ({
    pullRunId: String(row.pull_run_id),
    status: String(row.status),
    archiveStatus: String(row.archive_status),
    archiveKey: row.archive_key == null ? null : String(row.archive_key),
    completedAt: row.completed_at == null ? null : new Date(String(row.completed_at)).toISOString(),
    universe: row.universe === 'broad' || row.universe === 'near_tip' || row.universe === 'closing' ? row.universe : null,
  }));
}

async function pullsFromRuns(
  store: ArchivePutStore,
  runs: Awaited<ReturnType<typeof loadRuns>>,
  budgets: { archiveReads: number },
): Promise<ArchivedPull[]> {
  const pulls: ArchivedPull[] = [];
  for (const run of runs) {
    if (run.archiveStatus !== 'archived' || !run.archiveKey) {
      pulls.push({
        pullRunId: run.pullRunId,
        coverage: run.status === 'started' || run.archiveStatus === 'pending' ? 'pending' : 'failed',
        archiveKey: run.archiveKey,
        observedAt: null,
        controllerEnqueuedAt: null,
        observationClock: null,
        universe: run.universe,
        rows: [],
      });
      continue;
    }
    budgets.archiveReads += 1;
    const verified = await verifyStoredArchive({ store, key: run.archiveKey });
    if (!verified.ok) {
      const invalidClock = verified.message.includes('observation clock') || verified.message.includes('observed_at');
      pulls.push({
        pullRunId: run.pullRunId,
        coverage: 'failed',
        archiveKey: run.archiveKey,
        observedAt: null,
        controllerEnqueuedAt: null,
        observationClock: null,
        universe: run.universe,
        readProblem: verified.reason === 'missing' ? 'missing' : invalidClock ? 'invalid_clock' : 'unreadable',
        rows: [],
      });
      continue;
    }
    const postTip = verified.envelope.timing === 'post_tip';
    pulls.push({
      pullRunId: run.pullRunId,
      coverage: postTip ? 'post_tip' : 'archived',
      archiveKey: run.archiveKey,
      observedAt: verified.envelope.observed_at ?? null,
      controllerEnqueuedAt: verified.envelope.controller_enqueued_at ?? null,
      observationClock: verified.envelope.observation_clock ?? null,
      universe: run.universe,
      rows: verified.envelope.rows.map((row) => ({
        playerId: Number(row.player_id),
        playerName: row.player_name,
        teamId: row.team_id == null ? null : Number(row.team_id),
        sportsbook: row.sportsbook,
        propType: row.prop_type,
        marketType: row.market_type,
        side: row.side,
        lineValue: row.line_value == null ? null : String(row.line_value),
        oddsAmerican: row.odds_american,
        oddsDecimal: row.odds_decimal == null ? null : String(row.odds_decimal),
        impliedProbability: row.implied_probability == null ? null : String(row.implied_probability),
        rawJsonPresent: row.raw_json != null,
      })),
    });
  }
  return pulls;
}

export async function handler(event?: unknown): Promise<{ status: string; processed: number; reason?: string; results?: FinalizerGameResult[]; stages?: FinalizerDbStage[] }> {
  const target = finalizerTarget();
  if (target === 'disabled') return { status: 'disabled', processed: 0 };
  if (target === 'refused') return { status: 'refused', processed: 0, reason: 'production finalizer execution is not authorized' };
  const parsed = parseFinalizerEvent(event);
  if ('error' in parsed) return { status: 'refused', processed: 0, reason: parsed.error };
  if (target === 'production') {
    if ('connectivityProbe' in parsed && parsed.connectivityProbe) return runProductionConnectivityProbe();
    return runProductionFinalizer(parsed);
  }
  if ('connectivityProbe' in parsed && parsed.connectivityProbe) {
    return { status: 'refused', processed: 0, reason: 'connectivity probe is production-only' };
  }
  const envFile = process.env.COURT_CONTEXT_STORAGE_IT_ENV
    ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
  const config = isolatedFinalizerConfig(envFile);
  const db = new pg.Client({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: false,
    connectionTimeoutMillis: 15_000,
  });
  const s3 = new S3Client({
    region: 'us-east-1',
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  });
  await db.connect();
  try {
    const archiveStore = s3ArchiveStore(s3, config.bucket);
    const objects = s3PropsObjectStore(s3, config.bucket);
    const maxGames = Number(process.env.HISTORICAL_FINALIZER_MAX_GAMES ?? '1');
    // Await before finally so db.end() cannot close the session mid-flight.
    return await executeHistoricalFinalizer({
      query: db,
      archiveStore,
      observationStore: objects,
      researchStore: objects,
      maxGames: Number.isInteger(maxGames) ? maxGames : 1,
      gameId: parsed.gameId,
      mode: parsed.mode,
    });
  } finally {
    await db.end();
  }
}

async function runProductionConnectivityProbe(): Promise<{ status: string; processed: number; reason?: string; stages?: FinalizerDbStage[] }> {
  const config = assertProductionFinalizerEnv();
  const stages: FinalizerDbStage[] = [];
  const db = productionFinalizerClient(config.connectionString);
  try {
    stages.push('connect');
    try {
      await db.connect();
    } catch (err) {
      throw dbStageError('connect', err);
    }
    stages.push('authenticate');
    let currentUser = '';
    try {
      const who = await db.query<{ current_user: string }>('SELECT current_user');
      currentUser = String(who.rows[0]?.current_user ?? '');
    } catch (err) {
      throw dbStageError('authenticate', err);
    }
    if (!finalizerDatabaseUserIsReadRole(currentUser)) {
      throw new Error('finalizer database failed at authenticate: unexpected database role');
    }
    stages.push('session_init');
    try {
      await db.query('SELECT 1');
    } catch (err) {
      throw dbStageError('session_init', err);
    }
    stages.push('lock_acquire');
    try {
      const locked = await db.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::int) AS locked', [LOCK_KEY]);
      if (locked.rows[0]?.locked !== true) throw new Error('advisory lock was not acquired');
      await db.query('SELECT pg_advisory_unlock($1::int)', [LOCK_KEY]);
    } catch (err) {
      throw dbStageError('lock_acquire', err);
    }
    stages.push('candidate_query');
    try {
      await db.query(
        `SELECT game_id::text
           FROM analytics.games
          WHERE game_id = $1
          LIMIT 1`,
        ['21718234'],
      );
      await db.query(
        `SELECT pull_run_id::text
           FROM raw.player_prop_game_runs
          WHERE game_id = $1
          LIMIT 1`,
        ['21718234'],
      );
    } catch (err) {
      throw dbStageError('candidate_query', err);
    }
    stages.push('cleanup');
    return { status: 'connectivity_ok', processed: 0, stages };
  } finally {
    try {
      await db.end();
    } catch (err) {
      throw dbStageError('cleanup', err);
    }
  }
}

async function runProductionFinalizer(parsed: { gameId?: string; mode: FinalizerMode }): Promise<{ status: string; processed: number; reason?: string; results?: FinalizerGameResult[] }> {
  const config = assertProductionFinalizerEnv();
  const db = productionFinalizerClient(config.connectionString);
  const s3 = new S3Client({ region: 'us-east-1' });
  try {
    try {
      await db.connect();
    } catch (err) {
      throw dbStageError('connect', err);
    }
    try {
      const who = await db.query<{ current_user: string }>('SELECT current_user');
      if (!finalizerDatabaseUserIsReadRole(String(who.rows[0]?.current_user ?? ''))) {
        throw new Error('unexpected database role');
      }
    } catch (err) {
      throw dbStageError('authenticate', err);
    }
    const archiveStore = s3ArchiveStore(s3, config.bucket);
    const objects = productionPropsObjectStore(s3, config.bucket);
    const maxGames = Number(process.env.HISTORICAL_FINALIZER_MAX_GAMES ?? '1');
    // Await before finally so db.end() cannot close the session mid-flight.
    const out = await executeHistoricalFinalizer({
      query: db,
      archiveStore,
      observationStore: objects,
      researchStore: objects,
      maxGames: Number.isInteger(maxGames) ? maxGames : 1,
      gameId: parsed.gameId,
      mode: parsed.mode,
    });
    const reasons = [...new Set((out.results ?? []).map((row) => row.reason))].sort();
    console.log(JSON.stringify({
      event: 'historical_finalizer_result',
      status: out.status,
      processed: out.processed,
      mode: parsed.mode,
      gameId: parsed.gameId ?? null,
      reasons,
      candidates: out.budgets.candidates,
      queries: out.budgets.queries,
      archiveReads: out.budgets.archiveReads,
      publications: out.budgets.publications,
      failed: (out.results ?? []).filter((row) => row.status === 'failed').length,
    }));
    return out;
  } finally {
    try {
      await db.end();
    } catch (err) {
      throw dbStageError('cleanup', err);
    }
  }
}

function isolatedFinalizerConfig(filePath: string): {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
} {
  const values = new Map<string, string>();
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) values.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  const config = {
    host: values.get('PGHOST') ?? '',
    port: Number(values.get('PGPORT')),
    database: values.get('PGDATABASE') ?? '',
    user: values.get('PGUSER') ?? '',
    password: values.get('PGPASSWORD') ?? '',
    endpoint: values.get('S3_ENDPOINT') ?? '',
    bucket: values.get('S3_BUCKET') ?? '',
    accessKeyId: values.get('S3_ACCESS_KEY_ID') ?? '',
    secretAccessKey: values.get('S3_SECRET_ACCESS_KEY') ?? '',
  };
  const joined = Object.values(config).join('\n');
  if (/supabase|amazonaws|pooler/i.test(joined)) throw new Error('finalizer target is not the isolated loopback');
  if (config.host !== '127.0.0.1' || config.port !== 55432 || config.database !== 'court_context_storage_it') {
    throw new Error('finalizer database is not the isolated loopback');
  }
  if (config.endpoint !== 'http://127.0.0.1:9000' || config.bucket !== 'court-context-storage-it') {
    throw new Error('finalizer object store is not the isolated loopback');
  }
  if (!config.user || !config.password || !config.accessKeyId || !config.secretAccessKey) {
    throw new Error('finalizer isolated credentials are incomplete');
  }
  return config;
}

function s3ArchiveStore(client: S3Client, bucket: string): ArchivePutStore {
  return {
    async get(key) {
      try {
        const found = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const body = found.Body ? Buffer.from(await found.Body.transformToByteArray()) : Buffer.alloc(0);
        return { body, metadata: found.Metadata ?? {}, etag: found.ETag ?? '' };
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        if (name === 'NoSuchKey' || name === 'NotFound') return null;
        throw error;
      }
    },
    async putIfAbsent() {
      throw new Error('historical finalizer cannot write pull archives');
    },
  };
}
