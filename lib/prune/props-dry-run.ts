/**
 * Read-only eligibility report for raw.player_prop_snapshots_v2.
 *
 * This does not delete, materialize, or write archives. A report is not
 * authorization to delete. A later destructive run must re-read the same
 * rows, re-check the gates, and use a new manifest that expires.
 *
 * Props Explorer movement still reads this table. Until that reader no longer
 * needs the raw row, rawRequiredByProduct stays true and those rows are blocked.
 */

import { RETENTION_DAYS } from '@/lib/prune/closing-lines';

export const PROPS_DRY_RUN_BATCH_LIMIT = 25;

export const PROTECTED_PRUNE_RELATIONS = [
  'analytics.player_game_logs',
  'research.prop_decision_lines',
  'research.prop_first_seen_lines',
  'analytics.game_odds_history',
] as const;

export const PROPS_DRY_RUN_SELECT_SQL = `
SELECT r.id::text AS id,
       r.game_id,
       r.fetched_at,
       r.market_type,
       r.side,
       r.pull_run_id,
       g.status AS game_status,
       g.start_time,
       gr.archive_status,
       gr.archive_key,
       gr.rows_archived
FROM raw.player_prop_snapshots_v2 r
LEFT JOIN analytics.games g ON g.game_id = r.game_id::text
LEFT JOIN raw.player_prop_game_runs gr
  ON r.pull_run_id IS NOT NULL
 AND gr.pull_run_id = r.pull_run_id
 AND gr.game_id = r.game_id::text
ORDER BY r.game_id, r.fetched_at, r.id
LIMIT $1
`.trim();

export type PropsDryRunStatus =
  | 'ELIGIBLE_VERIFIED'
  | 'BLOCKED_RETENTION_WINDOW'
  | 'BLOCKED_GAME_STATE'
  | 'BLOCKED_MISSING_CLOSING_LINE'
  | 'BLOCKED_RESEARCH_DEPENDENCY'
  | 'BLOCKED_MISSING_ARCHIVE'
  | 'BLOCKED_ARCHIVE_INTEGRITY'
  | 'BLOCKED_CURRENT_REFERENCE'
  | 'BLOCKED_UNKNOWN_CONTRACT';

export type PropsSnapshotCandidate = {
  id: string;
  gameId: number;
  fetchedAt: string;
  marketType: string | null;
  side: string | null;
  gameStatus: string | null;
  gameStartTime: string | null;
  closingLinePresent: boolean | null;
  firstSeenPresent: boolean | null;
  archiveKey: string | null;
  archiveStatus: string | null;
  rowsArchived: number | null;
  pullRowCount: number | null;
  checksumMatches: boolean | null;
  archiveComplete: boolean | null;
  currentBoardReferenced: boolean;
};

export type PropsDryRunDecision = {
  id: string;
  status: PropsDryRunStatus;
  reason: string;
};

export type PropsDryRunReport = {
  retentionDays: number;
  cutoff: string;
  batchLimit: number;
  examined: number;
  counts: Record<PropsDryRunStatus, number>;
  decisions: PropsDryRunDecision[];
  deleted: 0;
  s3Writes: 0;
  estimatedEligibleBytes: number | null;
};

const STATUSES: PropsDryRunStatus[] = [
  'ELIGIBLE_VERIFIED',
  'BLOCKED_RETENTION_WINDOW',
  'BLOCKED_GAME_STATE',
  'BLOCKED_MISSING_CLOSING_LINE',
  'BLOCKED_RESEARCH_DEPENDENCY',
  'BLOCKED_MISSING_ARCHIVE',
  'BLOCKED_ARCHIVE_INTEGRITY',
  'BLOCKED_CURRENT_REFERENCE',
  'BLOCKED_UNKNOWN_CONTRACT',
];

export function assertDryRunTarget(relation: string): void {
  if ((PROTECTED_PRUNE_RELATIONS as readonly string[]).includes(relation)) {
    throw new Error(`protected relation cannot be pruned: ${relation}`);
  }
  if (relation !== 'raw.player_prop_snapshots_v2') {
    throw new Error(`unsupported prune relation: ${relation}`);
  }
}

function emptyCounts(): Record<PropsDryRunStatus, number> {
  return Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<PropsDryRunStatus, number>;
}

function isOverUnder(candidate: PropsSnapshotCandidate): boolean {
  const market = (candidate.marketType ?? '').trim().toLowerCase();
  const side = (candidate.side ?? '').trim().toLowerCase();
  return market === 'over_under' && (side === 'over' || side === 'under');
}

export function classifyPropsSnapshot(
  candidate: PropsSnapshotCandidate,
  input: { now: Date; retentionDays?: number; rawRequiredByProduct?: boolean }
): PropsDryRunDecision {
  const retentionDays = input.retentionDays ?? RETENTION_DAYS;
  const cutoff = input.now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const fetched = Date.parse(candidate.fetchedAt);
  if (!candidate.id || !Number.isFinite(fetched)) {
    return { id: candidate.id, status: 'BLOCKED_UNKNOWN_CONTRACT', reason: 'identity_or_time_unreadable' };
  }
  if (fetched >= cutoff) {
    return { id: candidate.id, status: 'BLOCKED_RETENTION_WINDOW', reason: 'inside_retention_window' };
  }
  if (candidate.currentBoardReferenced) {
    return { id: candidate.id, status: 'BLOCKED_CURRENT_REFERENCE', reason: 'current_board_still_references_row' };
  }
  if (candidate.gameStatus !== 'Final' || !candidate.gameStartTime) {
    return { id: candidate.id, status: 'BLOCKED_GAME_STATE', reason: 'game_not_final' };
  }
  if (!isOverUnder(candidate)) {
    return { id: candidate.id, status: 'BLOCKED_UNKNOWN_CONTRACT', reason: 'market_not_in_closing_line_contract' };
  }
  if (input.rawRequiredByProduct !== false) {
    return {
      id: candidate.id,
      status: 'BLOCKED_RESEARCH_DEPENDENCY',
      reason: 'props_explorer_movement_still_reads_raw_snapshots',
    };
  }
  if (candidate.closingLinePresent == null || candidate.firstSeenPresent == null) {
    return { id: candidate.id, status: 'BLOCKED_UNKNOWN_CONTRACT', reason: 'research_evidence_missing' };
  }
  if (!candidate.closingLinePresent) {
    return { id: candidate.id, status: 'BLOCKED_MISSING_CLOSING_LINE', reason: 'closing_line_absent' };
  }
  if (!candidate.firstSeenPresent) {
    return { id: candidate.id, status: 'BLOCKED_RESEARCH_DEPENDENCY', reason: 'first_seen_line_absent' };
  }
  if (!candidate.archiveKey || candidate.archiveStatus !== 'archived') {
    return { id: candidate.id, status: 'BLOCKED_MISSING_ARCHIVE', reason: 'archived_object_not_recorded' };
  }
  if (candidate.archiveComplete !== true || candidate.rowsArchived == null || candidate.pullRowCount == null || candidate.rowsArchived !== candidate.pullRowCount) {
    return { id: candidate.id, status: 'BLOCKED_ARCHIVE_INTEGRITY', reason: 'archive_incomplete' };
  }
  if (candidate.checksumMatches !== true) {
    return { id: candidate.id, status: 'BLOCKED_ARCHIVE_INTEGRITY', reason: 'checksum_not_verified' };
  }
  return { id: candidate.id, status: 'ELIGIBLE_VERIFIED', reason: 'retention_contract_satisfied' };
}

function compareCandidates(left: PropsSnapshotCandidate, right: PropsSnapshotCandidate): number {
  if (left.gameId !== right.gameId) return left.gameId - right.gameId;
  if (left.fetchedAt !== right.fetchedAt) return left.fetchedAt < right.fetchedAt ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function buildPropsDryRunReport(
  candidates: readonly PropsSnapshotCandidate[],
  input: {
    now: Date;
    retentionDays?: number;
    batchLimit?: number;
    rawRequiredByProduct?: boolean;
    averageRowBytes?: number | null;
  }
): PropsDryRunReport {
  assertDryRunTarget('raw.player_prop_snapshots_v2');
  const retentionDays = input.retentionDays ?? RETENTION_DAYS;
  const batchLimit = input.batchLimit ?? PROPS_DRY_RUN_BATCH_LIMIT;
  if (!Number.isInteger(batchLimit) || batchLimit < 1) {
    throw new Error('batch_limit_invalid');
  }
  const ordered = [...candidates].sort(compareCandidates).slice(0, batchLimit);
  const counts = emptyCounts();
  const decisions = ordered.map((candidate) => {
    const decision = classifyPropsSnapshot(candidate, {
      now: input.now,
      retentionDays,
      rawRequiredByProduct: input.rawRequiredByProduct,
    });
    counts[decision.status] += 1;
    return decision;
  });
  const eligible = counts.ELIGIBLE_VERIFIED;
  const average = input.averageRowBytes;
  return {
    retentionDays,
    cutoff: new Date(input.now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString(),
    batchLimit,
    examined: ordered.length,
    counts,
    decisions,
    deleted: 0,
    s3Writes: 0,
    estimatedEligibleBytes:
      average != null && Number.isFinite(average) && average >= 0 ? Math.round(average * eligible) : null,
  };
}
