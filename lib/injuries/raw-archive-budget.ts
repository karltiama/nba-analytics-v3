/**
 * Hard budgets for BallDontLie raw injury archival and expiration.
 * Application-estimated payload bytes are not a substitute for Supabase billing.
 */

export const INJURY_RAW_ARCHIVE_ENTITY = 'raw_player_injuries';
export const INJURY_RAW_ARCHIVE_SOURCE_TABLE = 'raw.player_injuries';

/** Max rows fetched/written in one archive invocation (partition batches). */
export const INJURY_RAW_ARCHIVE_MAX_ROWS_PER_INVOCATION = 2_000;

/** Max uncompressed NDJSON bytes assembled in memory per invocation. */
export const INJURY_RAW_ARCHIVE_MAX_UNCOMPRESSED_BYTES = 2_000_000;

/** Max S3 PutObject / Head / Get operations per invocation. */
export const INJURY_RAW_ARCHIVE_MAX_S3_OPS = 40;

/** Soft wall-clock budget under a 60s Lambda timeout. */
export const INJURY_RAW_RETENTION_DEADLINE_MS = 50_000;

/** Max rows expired in one destructive invocation. */
export const INJURY_RAW_EXPIRE_MAX_ROWS = 2_000;

/**
 * Organization-wide proposed Free-plan egress operating targets (bytes/month).
 * Documented safeguards — not live enforcers beyond the per-invocation gates.
 */
export const INJURY_EGRESS_OPERATING_TARGETS = {
  normalMax: 3 * 1024 * 1024 * 1024,
  investigateAbove: 3 * 1024 * 1024 * 1024,
  suspendDiscretionaryAbove: 4 * 1024 * 1024 * 1024,
  restrictNonessentialAbove: 4.5 * 1024 * 1024 * 1024,
  freePlanCap: 5 * 1024 * 1024 * 1024,
} as const;

export type InjuryArchiveBudgetState = {
  rowsSelected: number;
  uncompressedBytes: number;
  s3Ops: number;
  startedAtMs: number;
};

export function createInjuryArchiveBudgetState(nowMs = Date.now()): InjuryArchiveBudgetState {
  return { rowsSelected: 0, uncompressedBytes: 0, s3Ops: 0, startedAtMs: nowMs };
}

export type InjuryArchiveBudgetDecision =
  | { ok: true }
  | { ok: false; reason: string };

export function assertInjuryArchiveBudget(
  state: InjuryArchiveBudgetState,
  next: { rows?: number; uncompressedBytes?: number; s3Ops?: number },
  nowMs = Date.now()
): InjuryArchiveBudgetDecision {
  if (nowMs - state.startedAtMs > INJURY_RAW_RETENTION_DEADLINE_MS) {
    return { ok: false, reason: 'deadline_exhausted' };
  }
  const rows = state.rowsSelected + (next.rows ?? 0);
  const bytes = state.uncompressedBytes + (next.uncompressedBytes ?? 0);
  const s3 = state.s3Ops + (next.s3Ops ?? 0);
  if (rows > INJURY_RAW_ARCHIVE_MAX_ROWS_PER_INVOCATION) {
    return { ok: false, reason: 'row_budget_exhausted' };
  }
  if (bytes > INJURY_RAW_ARCHIVE_MAX_UNCOMPRESSED_BYTES) {
    return { ok: false, reason: 'uncompressed_byte_budget_exhausted' };
  }
  if (s3 > INJURY_RAW_ARCHIVE_MAX_S3_OPS) {
    return { ok: false, reason: 's3_op_budget_exhausted' };
  }
  return { ok: true };
}

export function applyInjuryArchiveBudget(
  state: InjuryArchiveBudgetState,
  next: { rows?: number; uncompressedBytes?: number; s3Ops?: number }
): void {
  state.rowsSelected += next.rows ?? 0;
  state.uncompressedBytes += next.uncompressedBytes ?? 0;
  state.s3Ops += next.s3Ops ?? 0;
}

/** Estimate NDJSON size for planning without materializing rows. */
export function estimateInjuryNdjsonBytes(rowCount: number, avgPayloadBytes: number): number {
  // snapshot metadata overhead ≈ 180 bytes + JSON escaping of payload
  const perRow = Math.max(200, avgPayloadBytes + 180);
  return rowCount * perRow;
}
