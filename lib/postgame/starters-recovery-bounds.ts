/**
 * Workload and storage envelope for bounded starters recovery (M.0B).
 *
 * Every number here is a hard cap or a page-level bound. None is a production measurement.
 * The storage-it certification (lib/postgame/__tests__/starters-recovery.storage-it.test.ts)
 * measures real growth on isolated PostgreSQL 17 and fails if measured growth exceeds
 * startersRecoveryWorstBytes(n), before the ×2 safety factor is applied.
 */

import { conservativePhysicalBound, PHYSICAL_BOUND_PAGE_BYTES } from '@/lib/ops/storage-growth-bounds';

/** Hard caps for one invocation. A manifest or range above these is refused before any provider request. */
export const STARTERS_RECOVERY_MAX_GAMES = 25;
/** Real HTTP requests to BDL, including the limiter's own bounded 429 retries. */
export const STARTERS_RECOVERY_MAX_PROVIDER_CALLS = 25;
/** A date range wider than this is refused. Use several bounded batches instead. */
export const STARTERS_RECOVERY_MAX_ET_SPAN_DAYS = 31;
/**
 * Wall-clock limit for one invocation, including limiter waits (passed to fetchBdlLive as the
 * deadline). Past it, the batch stops cleanly and settles. Default 15 min; hard ceiling 30 min.
 */
export const STARTERS_RECOVERY_DEFAULT_RUNTIME_MS = 15 * 60 * 1000;
export const STARTERS_RECOVERY_MAX_RUNTIME_MS = 30 * 60 * 1000;
/** Consecutive 429 / timeout outcomes that stop the batch (the batch settles; it does not throw). */
export const STARTERS_RECOVERY_REFUSAL_CIRCUIT = 3;
export const STARTERS_RECOVERY_CANARY_GAMES = 1;
export const STARTERS_RECOVERY_ROWS_PER_GAME = 10;
/** analytics.game_starters heap + its primary key index. No other relation is written. */
export const STARTERS_RECOVERY_RELATION_COUNT = 1;

/**
 * Worst case for one 10-row game: one new heap page plus one new btree page (a leaf split).
 * Ten ~100-byte tuples fit on one 8 KiB page; ten ~60-byte index entries cause at most one
 * leaf split in the common case.
 */
export const STARTERS_RECOVERY_WORST_BYTES_PER_GAME = 2 * PHYSICAL_BOUND_PAGE_BYTES;

/**
 * Once per invocation: free-space-map fork (3 pages) and visibility-map fork (1 page).
 * Measured on storage-it: after VACUUM FULL rewrote the table without these forks, the first
 * single-game insert grew analytics.game_starters by 32,768 bytes (8 KiB heap + 24 KiB FSM),
 * twice the per-game page estimate. The next 25 games together added 32,768 bytes.
 */
export const STARTERS_RECOVERY_FORK_ALLOWANCE_BYTES = 4 * PHYSICAL_BOUND_PAGE_BYTES;

/**
 * Provider JSON per game for the current_season_box payload gate (not a physical bound).
 * 2025 characterization: 23.5 lineup rows/game on average. 64 KB covers several times that.
 */
export const STARTERS_RECOVERY_PAYLOAD_BYTES_PER_GAME = 64_000;

/**
 * A lineup response larger than the admission payload estimate is refused (not archived, not
 * certified, not written), so the payload estimate admission used is also a hard cap.
 */
export const STARTERS_RECOVERY_MAX_RESPONSE_BYTES = STARTERS_RECOVERY_PAYLOAD_BYTES_PER_GAME;

function assertGameCount(gameCount: number): void {
  if (!Number.isInteger(gameCount) || gameCount < 1 || gameCount > STARTERS_RECOVERY_MAX_GAMES) {
    throw new Error(`starters recovery game count is outside 1..${STARTERS_RECOVERY_MAX_GAMES}`);
  }
}

/** Pre-safety-factor worst case for one invocation. storage-it fails if measured growth exceeds it. */
export function startersRecoveryWorstBytes(gameCount: number): number {
  assertGameCount(gameCount);
  return STARTERS_RECOVERY_FORK_ALLOWANCE_BYTES + STARTERS_RECOVERY_WORST_BYTES_PER_GAME * gameCount;
}

/** Reservation size for admitPersistentWrite: worst case × safety factor, page-rounded. */
export function startersRecoveryPhysicalBound(gameCount: number): number {
  return conservativePhysicalBound(startersRecoveryWorstBytes(gameCount), STARTERS_RECOVERY_RELATION_COUNT);
}

export function startersRecoveryPayloadEstimate(gameCount: number): number {
  assertGameCount(gameCount);
  return STARTERS_RECOVERY_PAYLOAD_BYTES_PER_GAME * gameCount;
}
