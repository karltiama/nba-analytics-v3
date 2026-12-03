/**
 * Explicit one-batch statistical recovery.
 * A scheduled event cannot select this path. An approval flag, a game list,
 * or kind historical_recovery cannot select it either. Dry-run is the mode
 * that plans without fetching. Execute requires the matching authorization
 * string, a fresh cluster measurement, and room under the operating target
 * for this reservation plus the scoreboard and props envelopes.
 */

import { CLUSTER_WARNING_BYTES } from '../../lib/ops/storage-budget';
import {
  PROPS_CONTROLLER_PHYSICAL_GROWTH_BOUND_BYTES,
  PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES,
  SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES,
  statisticalRecoveryPhysicalBound,
} from '../../lib/ops/storage-growth-bounds';
import { planRecovery, type RecoveryPlan } from './recovery-plan';

export const BOUNDED_RECOVERY_AUTHORIZATION_ENV = 'STATISTICAL_RECOVERY_AUTHORIZATION';
export const BOUNDED_RECOVERY_WRITER_ID = 'nightly-bdl-updater';
export const BOUNDED_RECOVERY_ROLE = 'court_context_ingestion';
export const BOUNDED_RECOVERY_CONCURRENT_WORKERS = 2;
/** Same writer ids the scoreboard and props admission modules reserve under. */
export const BOUNDED_RECOVERY_SCOREBOARD_WRITER = 'scoreboard-collector';
export const BOUNDED_RECOVERY_PROPS_CONTROLLER_WRITER = 'player-props-controller';
export const BOUNDED_RECOVERY_PROPS_WORKER_WRITER = 'player-props-worker';

export const BOUNDED_RECOVERY_TABLES = [
  'raw.games',
  'raw.players',
  'raw.player_game_stats_row',
  'raw.player_game_stat_document',
  'analytics.players',
  'analytics.games',
  'analytics.player_game_logs',
  'analytics.team_game_stats',
  'analytics.team_season_averages',
  'analytics.player_season_averages',
] as const;

const WRITE_GRANT = Symbol('bounded-statistical-recovery-write');

/** Manual requests carry the environment authorization. Scheduled requests are built inside the handler. */
export type RecoveryRequestOrigin = 'manual_authorization' | 'scheduled_reconciliation';

export type BoundedRecoveryGrant = {
  readonly purpose: typeof WRITE_GRANT;
  readonly gameIds: readonly number[];
  readonly authorization: string;
  readonly origin: RecoveryRequestOrigin;
};

export type RecoveryArchiveResult =
  | { archived: true; keys: readonly string[] }
  | { archived: false; reason: string };

export type RecoveryArchiver = (input: {
  plan: RecoveryPlan;
  games: readonly unknown[];
  stats: readonly unknown[];
}) => Promise<RecoveryArchiveResult>;

export function boundedRecoveryAuthorization(plan: Pick<RecoveryPlan, 'startDate' | 'endDate' | 'gameIds'>): string {
  const ids = [...plan.gameIds].sort((left, right) => left - right).join(',');
  return `bounded-statistical-recovery:${plan.startDate}:${plan.endDate}:${ids}`;
}

export function issueBoundedRecoveryGrant(
  plan: RecoveryPlan,
  origin: RecoveryRequestOrigin = 'manual_authorization'
): BoundedRecoveryGrant {
  return {
    purpose: WRITE_GRANT,
    gameIds: [...plan.gameIds],
    authorization: boundedRecoveryAuthorization(plan),
    origin,
  };
}

export function boundedRecoveryGrantMatches(grant: unknown, plan: RecoveryPlan): grant is BoundedRecoveryGrant {
  if (grant == null || typeof grant !== 'object') return false;
  const row = grant as Partial<BoundedRecoveryGrant>;
  if (row.purpose !== WRITE_GRANT) return false;
  if (row.authorization !== boundedRecoveryAuthorization(plan)) return false;
  if (!Array.isArray(row.gameIds) || row.gameIds.length !== plan.gameIds.length) return false;
  return row.gameIds.every((id, index) => id === plan.gameIds[index]);
}

export function acceptedRecoveryLogin(login: unknown): boolean {
  if (typeof login !== 'string') return false;
  const name = login.trim();
  return name === BOUNDED_RECOVERY_ROLE || name.startsWith(`${BOUNDED_RECOVERY_ROLE}.`);
}

export function recoveryMode(event: unknown): 'dry-run' | 'execute' | null {
  if (event == null || typeof event !== 'object' || !Object.prototype.hasOwnProperty.call(event, 'recovery')) {
    return null;
  }
  const body = (event as { recovery?: unknown }).recovery;
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return null;
  const mode = (body as { mode?: unknown }).mode;
  if (mode === 'dry-run' || mode === 'execute') return mode;
  return null;
}

export type BoundedRecoveryClassification =
  | { action: 'dry-run'; plan: RecoveryPlan }
  | { action: 'execute'; plan: RecoveryPlan; authorization: string }
  | { action: 'unauthorized'; reason: string }
  | { action: 'invalid'; reason: string };

export function classifyBoundedRecovery(
  event: unknown,
  env: NodeJS.ProcessEnv = process.env
): BoundedRecoveryClassification {
  const mode = recoveryMode(event);
  if (mode == null) return { action: 'invalid', reason: 'recovery mode is not dry-run or execute' };
  let plan: RecoveryPlan;
  try {
    plan = planRecovery(event, env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'recovery plan is invalid';
    return { action: 'invalid', reason };
  }
  if (mode === 'dry-run') return { action: 'dry-run', plan };
  if (plan.expected.length !== plan.gameIds.length) {
    return { action: 'unauthorized', reason: 'execute requires an expected final score for every game' };
  }
  const authorization = boundedRecoveryAuthorization(plan);
  const presented = (event as { recovery?: { authorization?: unknown } }).recovery?.authorization;
  const configured = (env[BOUNDED_RECOVERY_AUTHORIZATION_ENV] ?? '').trim();
  if (typeof presented !== 'string' || presented !== authorization || configured !== authorization) {
    return { action: 'unauthorized', reason: 'statistical recovery authorization does not match this manifest' };
  }
  return { action: 'execute', plan, authorization };
}

export type OperatingRoom = {
  ok: boolean;
  clusterBytes: number;
  protectedBytes: number;
  recoveryBoundBytes: number;
  concurrentBytes: number;
  projectedBytes: number;
  reason: string;
};

/**
 * Room under the 350,000,000-byte operating target.
 * Active ledger bytes are counted once. A scoreboard or props envelope that
 * is not already in that ledger is still reserved here, because those jobs
 * stay enabled and can claim during this batch.
 */
export function boundedRecoveryOperatingRoom(input: {
  clusterBytes: number;
  protectedBytes: number;
  gameCount: number;
  activeScoreboard?: boolean;
  activePropsController?: boolean;
  activePropsWorkers?: number;
}): OperatingRoom {
  const recoveryBoundBytes = statisticalRecoveryPhysicalBound(input.gameCount);
  const workers = input.activePropsWorkers ?? 0;
  let concurrentBytes = recoveryBoundBytes;
  if (input.activeScoreboard !== true) concurrentBytes += SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES;
  if (input.activePropsController !== true) concurrentBytes += PROPS_CONTROLLER_PHYSICAL_GROWTH_BOUND_BYTES;
  const missingWorkers = Math.max(0, BOUNDED_RECOVERY_CONCURRENT_WORKERS - workers);
  concurrentBytes += missingWorkers * PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES;
  const projectedBytes = input.clusterBytes + input.protectedBytes + concurrentBytes;
  const ok = Number.isSafeInteger(projectedBytes) && projectedBytes < CLUSTER_WARNING_BYTES;
  return {
    ok,
    clusterBytes: input.clusterBytes,
    protectedBytes: input.protectedBytes,
    recoveryBoundBytes,
    concurrentBytes,
    projectedBytes,
    reason: ok
      ? 'recovery reservation fits under the operating target with scoreboard and props envelopes'
      : 'operating target leaves no room for recovery while scoreboard and props stay enabled',
  };
}
