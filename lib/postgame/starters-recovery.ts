/**
 * Bounded starters recovery for season-2026 Finals missing analytics.game_starters (M.0B).
 *
 * Order for every game that is written:
 *   restricted-role check → bounded selection → exact authorization → storage admission
 *   → one BDL lineups GET → immutable S3 archive → archive read-back verification
 *   → certification from the archived bytes → insert-only transaction (10 rows) → settle.
 *
 * Dry run (the default) is plan-only: it reads the selection and the existing rows,
 * previews admission against a private in-memory ledger, and prints the authorization
 * token. It makes no provider request, no S3 write, no reservation and no database write.
 *
 * Does not activate the postgame Lambda, does not touch nightly, never deletes or updates rows.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  archiveEnvelope,
  readArchivedEnvelope,
  type AcqArchiveOutcome,
  type AcqArchiveStore,
} from '@/lib/acquisition/archive';
import { captureFetch, decodeBody, type CaptureResult } from '@/lib/acquisition/capture';
import { buildEnvelope, newRequestId, type AcqEnvelopeV1 } from '@/lib/acquisition/envelope';
import { extractStarterCandidatesFromArchive, type GameStarterCandidate } from '@/lib/archive/game-starters-from-lineups';
import { BDL_LINEUPS_BASE, LINEUPS_PATH } from '@/lib/balldontlie/lineups';
import { BdlRateLimitError, fetchBdlLive, shouldSkipLiveBdlHttp } from '@/lib/balldontlie/live-rate-limit';
import type { PlayerIdentityIndex } from '@/lib/identity/player-identity-resolve';
import { collectClusterMeasurement, type ClusterMeasurementLeasor } from '@/lib/ops/cluster-measurement';
import {
  admitPersistentWrite,
  MemoryStorageReservationStore,
  type AdmissionMeasurement,
  type StorageAdmissionDecision,
  type StorageReservationStore,
} from '@/lib/ops/storage-admission';
import { evaluateStartersStage } from '@/lib/postgame/starters-stage';
import { certifyRecoveryLineup } from '@/lib/postgame/starters-recovery-certify';
import {
  STARTERS_RECOVERY_DEFAULT_RUNTIME_MS,
  STARTERS_RECOVERY_MAX_ET_SPAN_DAYS,
  STARTERS_RECOVERY_MAX_GAMES,
  STARTERS_RECOVERY_MAX_PROVIDER_CALLS,
  STARTERS_RECOVERY_MAX_RESPONSE_BYTES,
  STARTERS_RECOVERY_MAX_RUNTIME_MS,
  STARTERS_RECOVERY_REFUSAL_CIRCUIT,
  STARTERS_RECOVERY_ROWS_PER_GAME,
  startersRecoveryPayloadEstimate,
  startersRecoveryPhysicalBound,
} from '@/lib/postgame/starters-recovery-bounds';
import {
  GAME_STARTERS_EXISTING_COUNT_SQL,
  GAME_STARTERS_EXISTING_COUNTS_SQL,
  GAME_STARTERS_INSERT_ONLY_SQL,
  GAME_STARTERS_RECOVERY_LOCK_SQL,
} from '@/lib/postgame/writes';

export const STARTERS_RECOVERY_SEASON = '2026';
export const STARTERS_RECOVERY_SOURCE = 'bdl_lineups_api_2026';
export const STARTERS_RECOVERY_WRITER_ID = 'starters-recovery';
export const STARTERS_RECOVERY_TARGET_ROLE = 'court_context_ingestion';
export const STARTERS_RECOVERY_COLLECTOR = { name: 'starters-recovery', version: 'm0b' } as const;
export const STARTERS_RECOVERY_ENDPOINT_FAMILY = 'lineups';
export const STARTERS_RECOVERY_TABLES = ['analytics.game_starters'] as const;

export type StartersRecoveryGame = {
  gameId: string;
  season: string;
  homeTeamId: string;
  awayTeamId: string;
  startTime: string;
  status: string;
  etDate: string;
};

export type StartersRecoveryLimits = { maxGames: number; maxProviderCalls: number; maxRuntimeMs: number };

export type StartersRecoverySelection =
  | { mode: 'manifest'; gameIds: string[] }
  | { mode: 'range'; etFrom: string; etTo: string };

export type StartersRecoveryPlan = {
  season: string;
  source: string;
  dryRun: boolean;
  /** Required for execute. Must equal the token a dry run printed for the same selection. */
  authorizeToken: string | null;
  selection: StartersRecoverySelection;
  limits: StartersRecoveryLimits;
  pullRunId: string;
  rawPrefix: string;
  /** Archive bucket for execute. Bound into the authorization token. */
  archiveTarget: string | null;
};

export type StartersRecoveryAction =
  | 'skip_complete'
  | 'fail_partial'
  | 'planned'
  | 'admission_denied'
  | 'waiting'
  | 'blocked'
  | 'archive_failed'
  | 'fail_closed'
  | 'ready_written'
  | 'cap_skipped'
  | 'not_attempted';

export type StartersRecoveryGameOutcome = {
  gameId: string;
  etDate: string;
  action: StartersRecoveryAction;
  reason: string | null;
  httpStatus: number | null;
  archiveKey: string | null;
  archiveStatus: AcqArchiveOutcome['status'] | null;
  bodySha256: string | null;
  rowsWritten: number;
  providerCalls: number;
};

export type StartersRecoveryStop = 'provider_refusals' | 'subscription_blocked' | 'provider_call_cap' | 'runtime_limit';

export type StartersRecoverySummary = {
  generatedAt: string;
  dryRun: boolean;
  season: string;
  source: string;
  writerId: string;
  pullRunId: string;
  writer: { currentUser: string; sessionUser: string };
  selection: StartersRecoverySelection;
  limits: StartersRecoveryLimits;
  authorization: string;
  candidateGames: number;
  skippedComplete: number;
  failedPartial: number;
  gamesToAcquire: number;
  providerCalls: number;
  readyGames: number;
  rowsWritten: number;
  stopped: StartersRecoveryStop | null;
  admission: {
    evaluated: boolean;
    allowed: boolean;
    reason: string | null;
    physicalBoundBytes: number | null;
    payloadEstimateBytes: number | null;
    clusterBytes: number | null;
    projectedBytes: number | null;
    ceilingBytes: number | null;
    measurementSource: string | null;
    measuredAt: string | null;
    reservation: 'none' | 'preview_only' | 'settled' | 'retained';
  };
  metrics: {
    runtimeMs: number;
    queries: number;
    archiveGzipBytes: number;
    providerPayloadBytes: number;
    postWriteClusterDeltaBytes: number | null;
  };
  outcomes: StartersRecoveryGameOutcome[];
};

type QueryResult<T> = { rows: T[]; rowCount: number | null };

export type StartersRecoverySql = {
  /** Reads. Runs on the restricted writer connection. */
  query: <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<QueryResult<T>>;
  /** DML inside the open write transaction. */
  writeQuery: <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<QueryResult<T>>;
  beginWrite: () => Promise<void>;
  commitWrite: () => Promise<void>;
  rollbackWrite: () => Promise<void>;
};

export type AcquiredLineups = {
  httpStatus: number | null;
  capture: CaptureResult | null;
  /** True when the per-batch provider-call cap refused this request before it was sent. */
  capRefused?: boolean;
};

export type StartersRecoveryPorts = {
  sql: StartersRecoverySql;
  /** Required for execute. Never used by a dry run. */
  archiveStore: AcqArchiveStore | null;
  /** Shared reservation ledger. Execute only; a dry run uses a private in-memory ledger. */
  reservations: StorageReservationStore;
  /**
   * Tests only. Execute refuses an in-memory ledger unless this is true, so production can
   * never run against a private ledger that other writers cannot see.
   */
  allowEphemeralReservationsForTests?: boolean;
  /** Fresh read-only cluster measurement (pg_database collector). */
  measure: () => Promise<AdmissionMeasurement>;
  resolveIdentityIndex: (providerPlayerIds: string[]) => Promise<PlayerIdentityIndex>;
  apiKey: string | null;
  now: () => Date;
  clockMs?: () => number;
  fetchImpl?: typeof fetch;
  /** Test seam. When set, live BDL is never called. beforeHttpAttempt enforces the call cap. */
  acquireLineups?: (gameId: string, hooks: { beforeHttpAttempt: () => void }) => Promise<AcquiredLineups>;
  newRequestId?: () => string;
  /** Same shape fetchBdlLive and shouldSkipLiveBdlHttp take. Defaults to process.env. */
  env?: Record<string, string | undefined>;
};

export class StartersRecoveryPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartersRecoveryPlanError';
  }
}

/** COMMIT failed and its outcome could not be read back. The game may or may not be stored. */
export class StartersRecoveryCommitUncertainError extends Error {
  constructor(
    readonly gameId: string,
    detail: string
  ) {
    super(`commit outcome for game ${gameId} is unknown (${detail}); run the verifier before anything else`);
    this.name = 'StartersRecoveryCommitUncertainError';
  }
}

/** The write connection stopped answering inside a transaction. Nothing was committed. */
export class StartersRecoveryConnectionLostError extends Error {
  constructor(
    readonly gameId: string,
    detail: string
  ) {
    super(`write connection failed during game ${gameId} (${detail}); no further games attempted`);
    this.name = 'StartersRecoveryConnectionLostError';
  }
}

class ProviderCallCapError extends Error {
  constructor() {
    super('provider call cap reached');
    this.name = 'ProviderCallCapError';
  }
}

const ET_DATE = /^\d{4}-\d{2}-\d{2}$/;
const GAME_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TOKEN = /^[0-9a-f]{16}$/;

// ---------------------------------------------------------------------------------------------
// Arguments, manifests and plans. All of this runs before any connection or provider request.
// ---------------------------------------------------------------------------------------------

export type StartersRecoveryArgs = {
  execute: boolean;
  acknowledged: boolean;
  authorizeToken: string | null;
  manifestPath: string | null;
  gameIds: string[];
  etFrom: string | null;
  etTo: string | null;
  maxGames: number | null;
  maxProviderCalls: number | null;
  maxRuntimeSeconds: number | null;
};

const VALUE_FLAGS = new Set([
  '--manifest',
  '--game-id',
  '--et-from',
  '--et-to',
  '--max-games',
  '--max-provider-calls',
  '--max-runtime-seconds',
  '--authorize',
]);
const BOOL_FLAGS = new Set(['--execute', '--i-understand-production-write']);

/** Strict: an unknown or misspelled flag is an error, not a silently ignored cap. */
export function parseStartersRecoveryArgv(argv: string[]): StartersRecoveryArgs {
  const out: StartersRecoveryArgs = {
    execute: false,
    acknowledged: false,
    authorizeToken: null,
    manifestPath: null,
    gameIds: [],
    etFrom: null,
    etTo: null,
    maxGames: null,
    maxProviderCalls: null,
    maxRuntimeSeconds: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (BOOL_FLAGS.has(arg)) {
      if (arg === '--execute') out.execute = true;
      else out.acknowledged = true;
      continue;
    }
    if (!VALUE_FLAGS.has(arg)) throw new StartersRecoveryPlanError(`unknown argument ${JSON.stringify(arg)}`);
    const next = argv[i + 1];
    if (next == null || next.startsWith('--')) throw new StartersRecoveryPlanError(`${arg} requires a value`);
    i += 1;
    switch (arg) {
      case '--manifest':
        out.manifestPath = next;
        break;
      case '--game-id':
        out.gameIds.push(next);
        break;
      case '--et-from':
        out.etFrom = next;
        break;
      case '--et-to':
        out.etTo = next;
        break;
      case '--max-games':
        out.maxGames = Number(next);
        break;
      case '--max-provider-calls':
        out.maxProviderCalls = Number(next);
        break;
      case '--max-runtime-seconds':
        out.maxRuntimeSeconds = Number(next);
        break;
      case '--authorize':
        out.authorizeToken = next;
        break;
    }
  }
  return out;
}

/** JSON string array, { gameIds: [...] }, or one id per line (# comments allowed). */
export function loadGameIdManifest(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) throw new StartersRecoveryPlanError('manifest is empty');
  let ids: unknown[];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new StartersRecoveryPlanError('manifest is not valid JSON');
    }
    if (Array.isArray(parsed)) ids = parsed;
    else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { gameIds?: unknown }).gameIds)) {
      ids = (parsed as { gameIds: unknown[] }).gameIds;
    } else {
      throw new StartersRecoveryPlanError('manifest JSON must be a string array or { gameIds: string[] }');
    }
  } else {
    ids = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  }
  if (ids.some((id) => typeof id !== 'string' && typeof id !== 'number')) {
    throw new StartersRecoveryPlanError('manifest game ids must be strings or integers');
  }
  return validateManifestIds(ids.map((id) => String(id).trim()));
}

export function validateManifestIds(ids: string[]): string[] {
  if (ids.length === 0) throw new StartersRecoveryPlanError('manifest has no game ids');
  if (ids.length > STARTERS_RECOVERY_MAX_GAMES) {
    throw new StartersRecoveryPlanError(
      `manifest has ${ids.length} games; max is ${STARTERS_RECOVERY_MAX_GAMES} before provider requests`
    );
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (!GAME_ID.test(id)) throw new StartersRecoveryPlanError(`invalid game id ${JSON.stringify(id)}`);
    if (seen.has(id)) throw new StartersRecoveryPlanError(`duplicate game id ${id}`);
    seen.add(id);
  }
  return ids;
}

function etDayNumber(value: string): number {
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!ET_DATE.test(value) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new StartersRecoveryPlanError(`invalid ET date ${JSON.stringify(value)} (YYYY-MM-DD)`);
  }
  return ms / 86_400_000;
}

export function buildStartersRecoveryPlan(input: {
  execute: boolean;
  acknowledged: boolean;
  authorizeToken?: string | null;
  gameIds?: string[] | null;
  etFrom?: string | null;
  etTo?: string | null;
  maxGames?: number | null;
  maxProviderCalls?: number | null;
  maxRuntimeSeconds?: number | null;
  pullRunId?: string;
  rawPrefix?: string | null;
  archiveTarget?: string | null;
}): StartersRecoveryPlan {
  if (input.execute && !input.acknowledged) {
    throw new StartersRecoveryPlanError('Safety stop: --execute requires --i-understand-production-write');
  }
  const token = input.authorizeToken?.trim() || null;
  if (input.execute && !token) {
    throw new StartersRecoveryPlanError('Safety stop: --execute requires --authorize <token> from a dry run of the same selection');
  }
  if (token && !TOKEN.test(token)) throw new StartersRecoveryPlanError('--authorize must be the 16-hex token a dry run printed');

  const ids = input.gameIds && input.gameIds.length > 0 ? validateManifestIds(input.gameIds) : null;
  const etFrom = input.etFrom?.trim() || null;
  const etTo = input.etTo?.trim() || null;
  if (ids && (etFrom || etTo)) {
    throw new StartersRecoveryPlanError('use either a game-id manifest or an ET date range, not both');
  }
  let selection: StartersRecoverySelection;
  if (ids) {
    selection = { mode: 'manifest', gameIds: ids };
  } else {
    if (!etFrom || !etTo) {
      throw new StartersRecoveryPlanError('selection is unbounded: pass --manifest/--game-id, or both --et-from and --et-to');
    }
    const span = etDayNumber(etTo) - etDayNumber(etFrom);
    if (span < 0) throw new StartersRecoveryPlanError('--et-from must be on or before --et-to');
    if (span + 1 > STARTERS_RECOVERY_MAX_ET_SPAN_DAYS) {
      throw new StartersRecoveryPlanError(`ET range spans ${span + 1} days; max is ${STARTERS_RECOVERY_MAX_ET_SPAN_DAYS}`);
    }
    selection = { mode: 'range', etFrom, etTo };
  }

  const maxGames = input.maxGames ?? STARTERS_RECOVERY_MAX_GAMES;
  const maxProviderCalls = input.maxProviderCalls ?? STARTERS_RECOVERY_MAX_PROVIDER_CALLS;
  if (!Number.isInteger(maxGames) || maxGames < 1 || maxGames > STARTERS_RECOVERY_MAX_GAMES) {
    throw new StartersRecoveryPlanError(`--max-games must be 1..${STARTERS_RECOVERY_MAX_GAMES}`);
  }
  if (!Number.isInteger(maxProviderCalls) || maxProviderCalls < 1 || maxProviderCalls > STARTERS_RECOVERY_MAX_PROVIDER_CALLS) {
    throw new StartersRecoveryPlanError(`--max-provider-calls must be 1..${STARTERS_RECOVERY_MAX_PROVIDER_CALLS}`);
  }
  const maxRuntimeMs = input.maxRuntimeSeconds == null ? STARTERS_RECOVERY_DEFAULT_RUNTIME_MS : input.maxRuntimeSeconds * 1000;
  if (!Number.isInteger(maxRuntimeMs) || maxRuntimeMs < 1000 || maxRuntimeMs > STARTERS_RECOVERY_MAX_RUNTIME_MS) {
    throw new StartersRecoveryPlanError(`--max-runtime-seconds must be 1..${STARTERS_RECOVERY_MAX_RUNTIME_MS / 1000}`);
  }
  if (selection.mode === 'manifest' && selection.gameIds.length > maxGames) {
    throw new StartersRecoveryPlanError(`manifest has ${selection.gameIds.length} games; --max-games is ${maxGames}`);
  }
  const archiveTarget = input.archiveTarget?.trim() || null;
  if (input.execute && !archiveTarget) {
    throw new StartersRecoveryPlanError('execute requires an archive bucket (immutable archive before serving writes)');
  }

  return {
    season: STARTERS_RECOVERY_SEASON,
    source: STARTERS_RECOVERY_SOURCE,
    dryRun: !input.execute,
    authorizeToken: token,
    selection,
    limits: { maxGames, maxProviderCalls, maxRuntimeMs },
    pullRunId: input.pullRunId ?? `starters-recovery-${randomUUID()}`,
    rawPrefix: input.rawPrefix?.trim() || 'raw',
    archiveTarget,
  };
}

/**
 * Exact authorization: a hash of what will run. A dry run prints it; execute must present it
 * and recomputes it from a fresh selection. A different game set, cap, prefix or bucket refuses.
 */
export function startersRecoveryAuthorization(plan: StartersRecoveryPlan, selectedGameIds: string[], archiveTarget: string | null): string {
  const canonical = JSON.stringify({
    v: 2,
    writer: STARTERS_RECOVERY_WRITER_ID,
    season: plan.season,
    source: plan.source,
    role: STARTERS_RECOVERY_TARGET_ROLE,
    games: selectedGameIds,
    maxGames: plan.limits.maxGames,
    maxProviderCalls: plan.limits.maxProviderCalls,
    maxRuntimeMs: plan.limits.maxRuntimeMs,
    rawPrefix: plan.rawPrefix,
    archiveTarget,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Manifest: every listed id, so a complete game reports skip_complete and a wrong id refuses.
 * Range: only games that are not already complete, so a rerun advances to the next missing games.
 * Both: Final, season 2026 only, deterministic order, hard LIMIT.
 */
export function startersRecoveryCandidateSql(plan: StartersRecoveryPlan): { text: string; params: unknown[] } {
  const params: unknown[] = [plan.season];
  const clauses = [`g.season = $1`, `g.status = 'Final'`];
  if (plan.selection.mode === 'manifest') {
    params.push(plan.selection.gameIds);
    clauses.push(`g.game_id = any($${params.length}::text[])`);
  } else {
    params.push(plan.selection.etFrom);
    clauses.push(`(g.start_time at time zone 'America/New_York')::date >= $${params.length}::date`);
    params.push(plan.selection.etTo);
    clauses.push(`(g.start_time at time zone 'America/New_York')::date <= $${params.length}::date`);
    clauses.push(
      `(select count(*) from analytics.game_starters s where s.game_id = g.game_id and s.season = g.season) <> ${STARTERS_RECOVERY_ROWS_PER_GAME}`
    );
  }
  params.push(plan.limits.maxGames);
  const text = `
    select g.game_id::text as "gameId",
           g.season::text as season,
           g.home_team_id::text as "homeTeamId",
           g.away_team_id::text as "awayTeamId",
           g.start_time::text as "startTime",
           g.status::text as status,
           (g.start_time at time zone 'America/New_York')::date::text as "etDate"
      from analytics.games g
     where ${clauses.join('\n       and ')}
     order by g.start_time, g.game_id
     limit $${params.length}
  `;
  return { text, params };
}

// ---------------------------------------------------------------------------------------------
// Restricted writer identity. No postgres, no superuser, no privileged fallback.
// ---------------------------------------------------------------------------------------------

export const STARTERS_RECOVERY_WRITER_IDENTITY_SQL = `
  select current_user::text as "currentUser",
         session_user::text as "sessionUser",
         r.rolsuper as "isSuper",
         r.rolbypassrls as "bypassRls",
         (r.rolcreaterole or r.rolcreatedb) as "canCreate",
         has_table_privilege('analytics.game_starters', 'SELECT') as "canSelect",
         has_table_privilege('analytics.game_starters', 'INSERT') as "canInsert",
         (has_table_privilege('analytics.game_starters', 'UPDATE')
           or has_any_column_privilege('analytics.game_starters', 'UPDATE')) as "canUpdate",
         has_table_privilege('analytics.game_starters', 'DELETE') as "canDelete",
         has_table_privilege('analytics.game_starters', 'TRUNCATE') as "canTruncate",
         has_table_privilege('analytics.games', 'SELECT') as "canReadGames",
         has_table_privilege('analytics.players', 'SELECT') as "canReadPlayers",
         has_table_privilege('analytics.player_provider_ids', 'SELECT') as "canReadProviderIds",
         exists (select 1 from pg_auth_members m where m.member = r.oid) as "hasMemberships"
    from pg_roles r
   where r.rolname = current_user
`;

export type WriterIdentityRow = {
  currentUser: string;
  sessionUser: string;
  isSuper: boolean;
  bypassRls: boolean;
  canCreate: boolean;
  canSelect: boolean;
  canInsert: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canTruncate: boolean;
  canReadGames: boolean;
  canReadPlayers: boolean;
  canReadProviderIds: boolean;
  /** Member of any role: SET ROLE could reach privileges these checks do not see. */
  hasMemberships: boolean;
};

export function evaluateWriterIdentity(row: WriterIdentityRow | undefined, execute: boolean): { ok: true } | { ok: false; reason: string } {
  if (!row) return { ok: false, reason: 'writer role is not visible in pg_roles' };
  if (row.currentUser !== STARTERS_RECOVERY_TARGET_ROLE) {
    return { ok: false, reason: `writer is ${row.currentUser}; recovery runs only as ${STARTERS_RECOVERY_TARGET_ROLE}` };
  }
  if (row.isSuper || row.bypassRls || row.canCreate) return { ok: false, reason: 'writer role is privileged (superuser, bypassrls, createrole or createdb)' };
  if (row.hasMemberships) {
    return { ok: false, reason: 'writer role is a member of another role; its effective privileges cannot be bounded' };
  }
  if (row.canUpdate || row.canDelete || row.canTruncate) {
    return { ok: false, reason: 'writer can UPDATE/DELETE/TRUNCATE analytics.game_starters; recovery is insert-only' };
  }
  if (!row.canSelect || !row.canReadGames || !row.canReadPlayers || !row.canReadProviderIds) {
    return { ok: false, reason: 'writer lacks SELECT needed for selection and identity (apply the M.0B grant migration)' };
  }
  if (execute && !row.canInsert) return { ok: false, reason: 'writer lacks INSERT on analytics.game_starters (apply the M.0B grant migration)' };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Cluster measurement (same read-only pg_database collector as scoreboard and injuries).
// ---------------------------------------------------------------------------------------------

export const STARTERS_RECOVERY_MEASUREMENT_SOURCE = 'starters-recovery:pg_database';

export async function measureStartersRecoveryCluster(leasor: ClusterMeasurementLeasor, now: () => Date): Promise<AdmissionMeasurement> {
  const unusable: AdmissionMeasurement = {
    clusterBytes: null,
    measuredAt: null,
    source: STARTERS_RECOVERY_MEASUREMENT_SOURCE,
    valid: false,
    complete: false,
  };
  try {
    const collected = await collectClusterMeasurement(await leasor.acquire());
    if (!collected.valid || collected.clusterBytes == null || !collected.databaseObservedAt) return unusable;
    return {
      clusterBytes: collected.clusterBytes,
      measuredAt: now().toISOString(),
      databaseObservedAt: collected.databaseObservedAt,
      source: STARTERS_RECOVERY_MEASUREMENT_SOURCE,
      valid: true,
      complete: true,
    };
  } catch {
    return unusable;
  }
}

// ---------------------------------------------------------------------------------------------
// Provider acquisition (one GET per game, real HTTP attempts counted and capped).
// ---------------------------------------------------------------------------------------------

async function defaultAcquireLineups(
  gameId: string,
  ports: StartersRecoveryPorts,
  hooks: { beforeHttpAttempt: () => void; deadlineMs: number }
): Promise<AcquiredLineups> {
  const env = ports.env ?? process.env;
  const url = new URL(LINEUPS_PATH, BDL_LINEUPS_BASE);
  url.searchParams.set('game_ids[]', gameId);
  let capture: CaptureResult | null = null;
  const capturingFetch: typeof fetch = async (input, init) => {
    capture = await captureFetch({ url: String(input), init, fetchImpl: ports.fetchImpl, now: ports.now });
    if (!capture.response) {
      const err = new Error(capture.transport_error?.message ?? 'transport error');
      err.name = capture.transport_error?.name ?? 'Error';
      throw err;
    }
    const headers = new Headers();
    const retryAfter = capture.response.headers['retry-after'];
    if (retryAfter) headers.set('retry-after', retryAfter);
    return new Response(new Uint8Array(decodeBody(capture.response)), { status: capture.response.http_status, headers });
  };
  try {
    const res = await fetchBdlLive(
      url.toString(),
      { method: 'GET', headers: { Authorization: ports.apiKey ?? '' } },
      {
        worker: 'postgame-starters',
        fetchImpl: capturingFetch,
        env,
        beforeHttpAttempt: hooks.beforeHttpAttempt,
        deadlineMs: hooks.deadlineMs,
        nowMs: ports.clockMs,
      }
    );
    return { httpStatus: res.status, capture };
  } catch (err) {
    if (err instanceof ProviderCallCapError) return { httpStatus: null, capture: null, capRefused: true };
    if (err instanceof BdlRateLimitError && err.code === 'config') {
      throw new StartersRecoveryPlanError(`Safety stop: BDL rate limiter is misconfigured (${err.message})`);
    }
    if (err instanceof BdlRateLimitError) return { httpStatus: err.code === 'timeout' ? 0 : 429, capture };
    return { httpStatus: 0, capture };
  }
}

// ---------------------------------------------------------------------------------------------
// Archive and restoration.
// ---------------------------------------------------------------------------------------------

/**
 * Restoration contract: an archive key alone is enough to rebuild the certified rows.
 * Reads the object, verifies body and envelope checksums, and returns the provider JSON.
 */
export async function readVerifiedLineupsPayload(
  store: AcqArchiveStore,
  key: string,
  expectedBodySha256: string
): Promise<{ payload: unknown; bodyBytes: number; envelope: AcqEnvelopeV1 }> {
  const envelope = await readArchivedEnvelope(store, key);
  if (!envelope.response) throw new Error(`archived envelope has no response: ${key}`);
  if (envelope.response.body_sha256 !== expectedBodySha256) throw new Error(`archived body checksum differs from the write: ${key}`);
  const body = decodeBody(envelope.response);
  return { payload: JSON.parse(body.toString('utf8')), bodyBytes: body.byteLength, envelope };
}

export async function restoreStarterRowsFromArchive(input: {
  store: AcqArchiveStore;
  key: string;
  expectedBodySha256: string;
  game: Omit<StartersRecoveryGame, 'startTime' | 'status' | 'etDate'>;
  identityIndex: PlayerIdentityIndex;
  observedAt: string;
  source?: string;
}): Promise<GameStarterCandidate[]> {
  const { payload } = await readVerifiedLineupsPayload(input.store, input.key, input.expectedBodySha256);
  const stage = evaluateStartersStage({
    game: input.game,
    payload,
    httpStatus: 200,
    identityIndex: input.identityIndex,
    observedAt: input.observedAt,
    attempt: 1,
    maxAttempts: 1,
  });
  const cert = certifyRecoveryLineup({ game: input.game, payload, stage });
  if (!cert.ok) throw new Error(`archived lineup no longer certifies: ${cert.reason}`);
  return cert.writes.map((w) => ({ ...w, source: input.source ?? STARTERS_RECOVERY_SOURCE }));
}

// ---------------------------------------------------------------------------------------------
// Run.
// ---------------------------------------------------------------------------------------------

function outcome(game: StartersRecoveryGame, action: StartersRecoveryAction, over: Partial<StartersRecoveryGameOutcome> = {}): StartersRecoveryGameOutcome {
  return {
    gameId: game.gameId,
    etDate: game.etDate,
    action,
    reason: null,
    httpStatus: null,
    archiveKey: null,
    archiveStatus: null,
    bodySha256: null,
    rowsWritten: 0,
    providerCalls: 0,
    ...over,
  };
}

function safeError(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.replace(/postgres(ql)?:\/\/[^\s]+/gi, '[redacted-url]').slice(0, 300);
}

export async function runStartersRecovery(plan: StartersRecoveryPlan, ports: StartersRecoveryPorts): Promise<StartersRecoverySummary> {
  const clock = ports.clockMs ?? Date.now;
  const started = clock();
  const generatedAt = ports.now().toISOString();
  let queries = 0;
  const read = async <T extends Record<string, unknown>>(text: string, params?: unknown[]) => {
    queries += 1;
    return ports.sql.query<T>(text, params);
  };
  const write = async <T extends Record<string, unknown>>(text: string, params?: unknown[]) => {
    queries += 1;
    return ports.sql.writeQuery<T>(text, params);
  };
  const tx = async (step: 'begin' | 'commit' | 'rollback') => {
    queries += 1;
    if (step === 'begin') return ports.sql.beginWrite();
    if (step === 'commit') return ports.sql.commitWrite();
    return ports.sql.rollbackWrite();
  };

  // 1. Restricted writer only. Checked before anything else touches data.
  let identity: WriterIdentityRow | undefined;
  try {
    identity = (await read<WriterIdentityRow>(STARTERS_RECOVERY_WRITER_IDENTITY_SQL)).rows[0];
  } catch (err) {
    throw new StartersRecoveryPlanError(
      `Safety stop: writer identity check failed (${safeError(err)}); the writer lacks SELECT/USAGE on analytics. Apply the M.0B grant migration.`
    );
  }
  const verdict = evaluateWriterIdentity(identity, !plan.dryRun);
  if (!verdict.ok) throw new StartersRecoveryPlanError(`Safety stop: ${verdict.reason}`);

  if (!plan.dryRun) {
    if (!ports.archiveStore) throw new StartersRecoveryPlanError('Safety stop: execute has no archive store');
    if (ports.reservations instanceof MemoryStorageReservationStore && ports.allowEphemeralReservationsForTests !== true) {
      throw new StartersRecoveryPlanError('Safety stop: execute requires the shared storage reservation ledger, not an in-memory one');
    }
    if (!ports.acquireLineups) {
      if (!ports.apiKey) throw new StartersRecoveryPlanError('Safety stop: BALLDONTLIE_API_KEY is required for execute');
      if (shouldSkipLiveBdlHttp(ports.env ?? process.env)) {
        throw new StartersRecoveryPlanError('Safety stop: live BDL HTTP is disabled here (DATA_MODE / OFFSEASON_MODE / CRON_DRY_RUN)');
      }
    }
  }

  // 2. Bounded selection. A manifest id that is not a season-2026 Final refuses the whole batch.
  const candidate = startersRecoveryCandidateSql(plan);
  const games = (await read<StartersRecoveryGame>(candidate.text, candidate.params)).rows;
  if (plan.selection.mode === 'manifest') {
    const found = new Set(games.map((g) => g.gameId));
    const missing = plan.selection.gameIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new StartersRecoveryPlanError(`manifest ids are not season-${plan.season} Final games: ${missing.join(',')}`);
    }
  }
  const selectedIds = games.map((g) => g.gameId);

  // 3. Exact authorization, before admission and before any provider request.
  const authorization = startersRecoveryAuthorization(plan, selectedIds, plan.archiveTarget);
  if (!plan.dryRun && plan.authorizeToken !== authorization) {
    throw new StartersRecoveryPlanError(
      `Safety stop: --authorize ${plan.authorizeToken} does not match this selection (${authorization}). Rerun the dry run and review it.`
    );
  }

  // 4. Existing rows for the whole batch in one read.
  const counts = new Map<string, number>();
  if (selectedIds.length > 0) {
    const res = await read<{ game_id: string; n: number }>(GAME_STARTERS_EXISTING_COUNTS_SQL, [plan.season, selectedIds]);
    for (const row of res.rows) counts.set(String(row.game_id), Number(row.n));
  }
  const outcomes: StartersRecoveryGameOutcome[] = [];
  const toAcquire: StartersRecoveryGame[] = [];
  for (const game of games) {
    const n = counts.get(game.gameId) ?? 0;
    if (n === STARTERS_RECOVERY_ROWS_PER_GAME) outcomes.push(outcome(game, 'skip_complete'));
    else if (n > 0) outcomes.push(outcome(game, 'fail_partial', { reason: `unexpected_existing_rows=${n}` }));
    else toAcquire.push(game);
  }

  const summary: StartersRecoverySummary = {
    generatedAt,
    dryRun: plan.dryRun,
    season: plan.season,
    source: plan.source,
    writerId: STARTERS_RECOVERY_WRITER_ID,
    pullRunId: plan.pullRunId,
    writer: { currentUser: identity!.currentUser, sessionUser: identity!.sessionUser },
    selection: plan.selection,
    limits: plan.limits,
    authorization,
    candidateGames: games.length,
    skippedComplete: outcomes.filter((o) => o.action === 'skip_complete').length,
    failedPartial: outcomes.filter((o) => o.action === 'fail_partial').length,
    gamesToAcquire: toAcquire.length,
    providerCalls: 0,
    readyGames: 0,
    rowsWritten: 0,
    stopped: null,
    admission: {
      evaluated: false,
      allowed: false,
      reason: null,
      physicalBoundBytes: null,
      payloadEstimateBytes: null,
      clusterBytes: null,
      projectedBytes: null,
      ceilingBytes: null,
      measurementSource: null,
      measuredAt: null,
      reservation: 'none',
    },
    metrics: { runtimeMs: 0, queries: 0, archiveGzipBytes: 0, providerPayloadBytes: 0, postWriteClusterDeltaBytes: null },
    outcomes,
  };
  const finish = () => {
    summary.metrics.runtimeMs = Math.max(0, clock() - started);
    summary.metrics.queries = queries;
    summary.outcomes = [...outcomes].sort((a, b) => selectedIds.indexOf(a.gameId) - selectedIds.indexOf(b.gameId));
    return summary;
  };
  if (toAcquire.length === 0) return finish();

  // 5. Storage admission before any provider request. A dry run previews against a private ledger.
  const physicalBound = startersRecoveryPhysicalBound(toAcquire.length);
  const payloadEstimate = startersRecoveryPayloadEstimate(toAcquire.length);
  const collected = await ports.measure();
  // Only a fresh pg_database snapshot from this collector counts; anything else is treated as unmeasured.
  const measurement: AdmissionMeasurement =
    collected.source === STARTERS_RECOVERY_MEASUREMENT_SOURCE && typeof collected.databaseObservedAt === 'string'
      ? collected
      : { ...collected, valid: false, complete: false };
  const reservations = plan.dryRun ? new MemoryStorageReservationStore() : ports.reservations;
  const admission: StorageAdmissionDecision = await admitPersistentWrite({
    writerId: STARTERS_RECOVERY_WRITER_ID,
    kind: 'current_season_ingestion',
    invocationId: plan.pullRunId,
    now: ports.now().toISOString(),
    measurement,
    physicalGrowthBoundBytes: physicalBound,
    tables: STARTERS_RECOVERY_TABLES,
    reservations,
    payload: { estimatedPayloadBytes: payloadEstimate },
  });
  summary.admission = {
    evaluated: true,
    allowed: admission.allowed,
    reason: admission.allowed ? null : admission.reason,
    physicalBoundBytes: physicalBound,
    payloadEstimateBytes: payloadEstimate,
    clusterBytes: admission.clusterBytes,
    projectedBytes: admission.projectedBytes,
    ceilingBytes: admission.ceilingBytes,
    measurementSource: measurement.source,
    measuredAt: measurement.measuredAt,
    reservation: plan.dryRun ? 'preview_only' : 'none',
  };
  if (!admission.allowed) {
    for (const game of toAcquire) outcomes.push(outcome(game, 'admission_denied', { reason: admission.reason }));
    return finish();
  }
  if (plan.dryRun) {
    for (const game of toAcquire) outcomes.push(outcome(game, 'planned'));
    return finish();
  }
  if (admission.alreadySettled) {
    summary.admission.reason = 'invocation already settled this reservation';
    for (const game of toAcquire) outcomes.push(outcome(game, 'not_attempted', { reason: 'already_settled' }));
    return finish();
  }
  const noted = await ports.reservations.noteWriteIntent({
    invocationId: plan.pullRunId,
    writerId: STARTERS_RECOVERY_WRITER_ID,
    boundBytes: physicalBound,
    intentAt: ports.now().toISOString(),
    inWrite: true,
  });
  if (!noted.ok) {
    summary.admission.allowed = false;
    summary.admission.reason = noted.reason;
    summary.admission.reservation = 'retained';
    for (const game of toAcquire) outcomes.push(outcome(game, 'admission_denied', { reason: noted.reason }));
    return finish();
  }

  // 6. Acquire → archive → verify → certify → insert-only, one game at a time.
  const store = ports.archiveStore!;
  const deadlineMs = started + plan.limits.maxRuntimeMs;
  let providerCalls = 0;
  let consecutiveRefused = 0;
  /** 'open': inside BEGIN..COMMIT. 'uncertain': COMMIT failed and its outcome is unknown. */
  let writeState: 'none' | 'open' | 'uncertain' = 'none';
  const beforeHttpAttempt = () => {
    if (providerCalls >= plan.limits.maxProviderCalls) throw new ProviderCallCapError();
    providerCalls += 1;
  };
  try {
    for (const game of toAcquire) {
      if (!summary.stopped && clock() >= deadlineMs) summary.stopped = 'runtime_limit';
      if (summary.stopped) {
        outcomes.push(outcome(game, summary.stopped === 'provider_call_cap' ? 'cap_skipped' : 'not_attempted', { reason: summary.stopped }));
        continue;
      }
      const callsBefore = providerCalls;
      const acquired = ports.acquireLineups
        ? await ports.acquireLineups(game.gameId, { beforeHttpAttempt }).catch((err) => {
            if (err instanceof ProviderCallCapError) return { httpStatus: null, capture: null, capRefused: true } as AcquiredLineups;
            throw err;
          })
        : await defaultAcquireLineups(game.gameId, ports, { beforeHttpAttempt, deadlineMs });
      const calls = providerCalls - callsBefore;
      if (acquired.capRefused) {
        summary.stopped = 'provider_call_cap';
        outcomes.push(outcome(game, 'cap_skipped', { reason: 'max_provider_calls', providerCalls: calls }));
        continue;
      }
      const status = acquired.httpStatus;
      if (status === 401 || status === 403) {
        summary.stopped = 'subscription_blocked';
        outcomes.push(outcome(game, 'blocked', { reason: 'SUBSCRIPTION_BLOCKED', httpStatus: status, providerCalls: calls }));
        continue;
      }
      if (status !== 200 || !acquired.capture?.response) {
        if (status === 429 || status === 0 || status == null) consecutiveRefused += 1;
        else consecutiveRefused = 0;
        const reason = status === 429 ? 'PROVIDER_429' : status === 0 || status == null ? 'NETWORK_TIMEOUT' : status >= 500 ? 'PROVIDER_5XX' : `HTTP_${status}`;
        outcomes.push(outcome(game, 'waiting', { reason, httpStatus: status, providerCalls: calls }));
        if (consecutiveRefused >= STARTERS_RECOVERY_REFUSAL_CIRCUIT) summary.stopped = 'provider_refusals';
        continue;
      }
      consecutiveRefused = 0;
      const responseBytes = decodeBody(acquired.capture.response).byteLength;
      if (responseBytes > STARTERS_RECOVERY_MAX_RESPONSE_BYTES) {
        // Several times a normal lineup. Not archived, not certified, not written.
        outcomes.push(
          outcome(game, 'fail_closed', { reason: `response_too_large: ${responseBytes} bytes`, httpStatus: status, providerCalls: calls })
        );
        continue;
      }

      // Archive the exact provider bytes. Nothing is certified or written unless ARCHIVED.
      let archived: AcqArchiveOutcome;
      try {
        const envelope = buildEnvelope({
          collector: STARTERS_RECOVERY_COLLECTOR,
          provider: 'balldontlie',
          league: 'nba',
          endpoint_family: STARTERS_RECOVERY_ENDPOINT_FAMILY,
          capture: acquired.capture,
          page_index: 0,
          identity: {
            request_id: (ports.newRequestId ?? newRequestId)(),
            pull_run_id: plan.pullRunId,
            attempt: 1,
            parent_request_id: null,
          },
          scope: { kind: 'game', scope_id: game.gameId, season: Number(game.season), game_id: game.gameId, game_date_et: game.etDate },
          controller_enqueued_at: null,
        });
        archived = await archiveEnvelope({ store, envelope, rawPrefix: plan.rawPrefix, now: ports.now });
      } catch (err) {
        outcomes.push(outcome(game, 'archive_failed', { reason: `envelope: ${safeError(err)}`, httpStatus: status, archiveStatus: 'ARCHIVE_FAILED', providerCalls: calls }));
        continue;
      }
      if (archived.status !== 'ARCHIVED') {
        const reason = archived.status === 'ARCHIVE_FAILED' ? `${archived.reason}: ${archived.error}` : 'IMMUTABILITY_CONFLICT';
        outcomes.push(outcome(game, 'archive_failed', { reason, httpStatus: status, archiveKey: archived.key, archiveStatus: archived.status, providerCalls: calls }));
        continue;
      }
      const base = { httpStatus: status, archiveKey: archived.key, archiveStatus: archived.status, bodySha256: archived.body_sha256, providerCalls: calls };
      summary.metrics.archiveGzipBytes += archived.gzip_bytes;

      // Read the object back and certify from the archived bytes, not from memory.
      let payload: unknown;
      try {
        const verified = await readVerifiedLineupsPayload(store, archived.key, archived.body_sha256);
        payload = verified.payload;
        summary.metrics.providerPayloadBytes += verified.bodyBytes;
      } catch (err) {
        outcomes.push(outcome(game, 'archive_failed', { ...base, archiveStatus: 'ARCHIVE_FAILED', reason: `archive_verify_failed: ${safeError(err)}` }));
        continue;
      }

      const providerIds = extractStarterCandidatesFromArchive(game.gameId, payload, game.season).starterCandidates.map((r) => r.playerId);
      const identityIndex = await ports.resolveIdentityIndex(providerIds);
      const stage = evaluateStartersStage({
        game: { gameId: game.gameId, season: game.season, homeTeamId: game.homeTeamId, awayTeamId: game.awayTeamId },
        payload,
        httpStatus: status,
        identityIndex,
        observedAt: ports.now().toISOString(),
        attempt: 1,
        maxAttempts: 1,
      });
      if (stage.status === 'WAITING') {
        outcomes.push(outcome(game, 'waiting', { ...base, reason: stage.reasonCode ?? 'WAITING' }));
        continue;
      }
      const cert = certifyRecoveryLineup({ game, payload, stage });
      if (!cert.ok) {
        const reason = stage.status !== 'READY' ? `${stage.status}:${stage.reasonCode ?? 'none'}` : `${cert.reason}: ${cert.detail}`;
        outcomes.push(outcome(game, 'fail_closed', { ...base, reason }));
        continue;
      }
      const writes = cert.writes.map((w) => ({ ...w, season: game.season, source: plan.source }));
      summary.readyGames += 1;

      // Insert-only. Lock the game, recount inside the transaction, write all ten or nothing.
      try {
        await tx('begin');
        writeState = 'open';
        await write(GAME_STARTERS_RECOVERY_LOCK_SQL, [game.gameId]);
        const again = Number((await write<{ n: number }>(GAME_STARTERS_EXISTING_COUNT_SQL, [game.gameId, game.season])).rows[0]?.n ?? 0);
        if (again !== 0) {
          await tx('rollback');
          writeState = 'none';
          outcomes.push(
            again === STARTERS_RECOVERY_ROWS_PER_GAME
              ? outcome(game, 'skip_complete', { ...base, reason: 'concurrent_complete' })
              : outcome(game, 'fail_partial', { ...base, reason: `unexpected_existing_rows=${again}` })
          );
          continue;
        }
        const inserted = await write(GAME_STARTERS_INSERT_ONLY_SQL, [
          writes.map((w) => w.gameId),
          writes.map((w) => w.teamId),
          writes.map((w) => w.playerId),
          writes.map((w) => w.position),
          writes.map((w) => w.season),
          writes.map((w) => w.source),
        ]);
        if ((inserted.rowCount ?? 0) !== STARTERS_RECOVERY_ROWS_PER_GAME) {
          await tx('rollback');
          writeState = 'none';
          outcomes.push(outcome(game, 'fail_closed', { ...base, reason: `insert_rowcount=${inserted.rowCount}` }));
          continue;
        }
      } catch (err) {
        // Nothing was committed. If the connection cannot even roll back, stop the batch.
        try {
          await tx('rollback');
        } catch (rollbackErr) {
          throw new StartersRecoveryConnectionLostError(game.gameId, `${safeError(err)}; rollback: ${safeError(rollbackErr)}`);
        }
        writeState = 'none';
        outcomes.push(outcome(game, 'fail_closed', { ...base, reason: `write: ${safeError(err)}` }));
        continue;
      }

      // COMMIT. A failed COMMIT is not proof that nothing was stored: read the game back.
      try {
        await tx('commit');
        writeState = 'none';
        summary.rowsWritten += STARTERS_RECOVERY_ROWS_PER_GAME;
        outcomes.push(outcome(game, 'ready_written', { ...base, rowsWritten: STARTERS_RECOVERY_ROWS_PER_GAME }));
      } catch (commitErr) {
        writeState = 'uncertain';
        let stored: number;
        try {
          stored = Number((await read<{ n: number }>(GAME_STARTERS_EXISTING_COUNT_SQL, [game.gameId, game.season])).rows[0]?.n ?? 0);
        } catch (readErr) {
          throw new StartersRecoveryCommitUncertainError(game.gameId, `${safeError(commitErr)}; read-back: ${safeError(readErr)}`);
        }
        if (stored === STARTERS_RECOVERY_ROWS_PER_GAME) {
          writeState = 'none';
          summary.rowsWritten += STARTERS_RECOVERY_ROWS_PER_GAME;
          outcomes.push(
            outcome(game, 'ready_written', { ...base, rowsWritten: STARTERS_RECOVERY_ROWS_PER_GAME, reason: `commit_error_reconciled_stored: ${safeError(commitErr)}` })
          );
        } else if (stored === 0) {
          writeState = 'none';
          outcomes.push(outcome(game, 'fail_closed', { ...base, reason: `commit_failed_not_stored: ${safeError(commitErr)}` }));
        } else {
          throw new StartersRecoveryCommitUncertainError(game.gameId, `${safeError(commitErr)}; read-back found ${stored} rows`);
        }
      }
    }
  } catch (err) {
    // Unexpected failure. The hold is never released here; only the operator stranded-recovery
    // path can release it, with evidence. It is marked not-in-write only when no transaction was
    // open and no COMMIT outcome is unknown; otherwise it stays in-write.
    summary.providerCalls = providerCalls;
    if (writeState === 'none') {
      await ports.reservations
        .noteWriteIntent({
          invocationId: plan.pullRunId,
          writerId: STARTERS_RECOVERY_WRITER_ID,
          boundBytes: physicalBound,
          intentAt: ports.now().toISOString(),
          inWrite: false,
        })
        .catch(() => undefined);
    }
    throw err;
  }
  summary.providerCalls = providerCalls;

  // 7. Every write transaction is closed. Measure again and settle the reservation.
  const after = await ports.measure().catch(() => null);
  if (after?.valid && typeof after.clusterBytes === 'number' && typeof measurement.clusterBytes === 'number') {
    summary.metrics.postWriteClusterDeltaBytes = after.clusterBytes - measurement.clusterBytes;
  }
  await admission.settle(after?.databaseObservedAt ? { databaseObservedAt: after.databaseObservedAt } : undefined);
  summary.admission.reservation = 'settled';
  return finish();
}

// ---------------------------------------------------------------------------------------------
// Post-write verification (read-only). Used by the canary procedure and after every batch.
// ---------------------------------------------------------------------------------------------

export type StartersRecoveryCheck = { name: string; ok: boolean; detail: string };

export async function verifyRecoveredGame(input: {
  /** Read-only queries (the CLI wraps them in BEGIN READ ONLY). */
  query: StartersRecoverySql['query'];
  store: AcqArchiveStore;
  gameId: string;
  archiveKey: string;
  bodySha256: string;
  resolveIdentityIndex: (providerPlayerIds: string[]) => Promise<PlayerIdentityIndex>;
  now: () => Date;
}): Promise<{ ok: boolean; checks: StartersRecoveryCheck[] }> {
  const checks: StartersRecoveryCheck[] = [];
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  const game = (
    await input.query<{ season: string; status: string; homeTeamId: string; awayTeamId: string }>(
      `select season::text as season, status::text as status, home_team_id::text as "homeTeamId", away_team_id::text as "awayTeamId"
         from analytics.games where game_id = $1`,
      [input.gameId]
    )
  ).rows[0];
  check('game_identity', game?.season === STARTERS_RECOVERY_SEASON && game?.status === 'Final', game ? `season=${game.season} status=${game.status}` : 'game not found');
  if (!game) return { ok: false, checks };

  const rows = (
    await input.query<{ team_id: string; player_id: string; position: string | null; season: string; source: string }>(
      `select team_id::text, player_id::text, position, season::text, source
         from analytics.game_starters where game_id = $1 order by team_id, player_id`,
      [input.gameId]
    )
  ).rows;
  const home = rows.filter((r) => r.team_id === game.homeTeamId).length;
  const away = rows.filter((r) => r.team_id === game.awayTeamId).length;
  check('ten_rows_5_plus_5', rows.length === 10 && home === 5 && away === 5, `rows=${rows.length} home=${home} away=${away}`);
  check('distinct_players', new Set(rows.map((r) => r.player_id)).size === rows.length, `distinct=${new Set(rows.map((r) => r.player_id)).size}`);
  check(
    'season_and_source',
    rows.length > 0 && rows.every((r) => r.season === STARTERS_RECOVERY_SEASON && r.source === STARTERS_RECOVERY_SOURCE),
    [...new Set(rows.map((r) => `${r.season}|${r.source}`))].join(',') || 'none'
  );

  const head = await input.store.head(input.archiveKey).catch(() => null);
  const meta = Object.fromEntries(Object.entries(head?.metadata ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  check('archive_object_exists', head != null, head ? 'head ok' : 'missing');
  check('archive_metadata_sha256', meta['body-sha256'] === input.bodySha256, `metadata=${meta['body-sha256'] ?? 'none'}`);

  let restored: GameStarterCandidate[] = [];
  try {
    const { envelope, payload } = await readVerifiedLineupsPayload(input.store, input.archiveKey, input.bodySha256);
    check(
      'archive_envelope_scope',
      envelope.provider === 'balldontlie' && envelope.endpoint_family === STARTERS_RECOVERY_ENDPOINT_FAMILY && envelope.scope.game_id === input.gameId,
      `provider=${envelope.provider} family=${envelope.endpoint_family} game=${envelope.scope.game_id}`
    );
    check('archive_checksums', true, 'body and envelope sha256 verified on read-back');
    const ids = extractStarterCandidatesFromArchive(input.gameId, payload, STARTERS_RECOVERY_SEASON).starterCandidates.map((r) => r.playerId);
    restored = await restoreStarterRowsFromArchive({
      store: input.store,
      key: input.archiveKey,
      expectedBodySha256: input.bodySha256,
      game: { gameId: input.gameId, season: game.season, homeTeamId: game.homeTeamId, awayTeamId: game.awayTeamId },
      identityIndex: await input.resolveIdentityIndex(ids),
      observedAt: input.now().toISOString(),
    });
  } catch (err) {
    check('archive_checksums', false, safeError(err));
  }
  const key = (r: { teamId?: string; team_id?: string; playerId?: string; player_id?: string; position: string | null }) =>
    `${r.teamId ?? r.team_id}|${r.playerId ?? r.player_id}|${r.position ?? ''}`;
  const fromArchive = restored.map(key).sort();
  const fromDb = rows.map(key).sort();
  check('archive_restores_rows', fromArchive.length === 10 && JSON.stringify(fromArchive) === JSON.stringify(fromDb), `archive=${fromArchive.length} db=${fromDb.length}`);
  return { ok: checks.every((c) => c.ok), checks };
}
