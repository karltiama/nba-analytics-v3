/**
 * Read-only retention report for raw.acquisition_requests.
 *
 * Fourteen days is the engineering window from the storage design. It is not a
 * product promise, and age alone is not eligibility. This module does not
 * delete rows and does not write S3. A report is not authorization to delete.
 *
 * The ledger trigger rejects DELETE, and the ingest role has no DELETE grant.
 * parse_ok, parse_error, archived_at, and created_at are not fields of
 * acq_envelope.v1. Game-status reuse (M1) reads those Postgres columns.
 * Eligibility requires coldEvidence from verifyColdAcquisition. A boolean is
 * not accepted. Evidence older than ACQ_COLD_EVIDENCE_MAX_AGE_MS is blocked.
 * HeadObject metadata and an ETag are not a SHA-256 of the gzip body.
 */

import { readArchivedEnvelope, type AcqArchiveStore } from '@/lib/acquisition/archive';
import { ACQ_COLD_EVIDENCE_MAX_AGE_MS, type ColdReplayEvidence } from '@/lib/acquisition/cold-verify';
import { envelopeSha256 } from '@/lib/acquisition/envelope';

export const ACQUISITION_RETENTION_DAYS = 14;
export const ACQUISITION_DRY_RUN_BATCH_LIMIT = 25;
export const ACQUISITION_RETENTION_MAX_BATCHES = 4;
export const ACQUISITION_SCAN_PAGE_SIZE = 25;
export const ACQUISITION_SCAN_MAX_PAGES = 8;
export const ACQUISITION_SCAN_MAX_ROWS = 200;
/** Database query time only. Archive reads use the execution deadline, not this clock. */
export const ACQUISITION_SCAN_MAX_MS = 5_000;
export const ACQUISITION_SCAN_MAX_QUERIES = 8;

/** Future deletes stay off. No environment variable can turn this on. */
export const DESTRUCTIVE_ACQUISITION_RETENTION_ENABLED = false;

export const ACQUISITION_DISPLAY_REFERENCES = [
  ['display.scoreboard_games', 'games_request_id'],
  ['display.scoreboard_games', 'box_request_id'],
  ['display.scoreboard_collector_state', 'last_games_request_id'],
  ['display.scoreboard_game_odds', 'request_id'],
  ['display.scoreboard_game_odds', 'withdrawn_request_id'],
  ['display.scoreboard_odds_state', 'last_success_request_id'],
] as const;

/**
 * Oldest request_started_at first, then request_id. This statement does not
 * delete. Pinned means one of the six display foreign keys. parent_request_id
 * is not a foreign key, so the child lookup is separate.
 *
 * LIMIT caps the rows returned. It does not cap the sort: request_started_at
 * has no index, so PostgreSQL still reads the whole ledger to find the first
 * rows. Each returned row can also scan the ledger again for parent_request_id,
 * which is unindexed. At the current ~20k rows that work is small. It grows
 * with the table. This PR does not add an index.
 */
export const ACQUISITION_DRY_RUN_SELECT_SQL = `
SELECT r.request_id,
       r.request_started_at,
       r.archive_status,
       r.s3_key,
       r.envelope_sha256,
       r.body_sha256,
       r.archived_at,
       r.http_status,
       r.parse_ok,
       r.endpoint_family,
       (
         EXISTS (SELECT 1 FROM display.scoreboard_games g WHERE g.games_request_id = r.request_id OR g.box_request_id = r.request_id)
         OR EXISTS (SELECT 1 FROM display.scoreboard_collector_state s WHERE s.last_games_request_id = r.request_id)
         OR EXISTS (SELECT 1 FROM display.scoreboard_game_odds o WHERE o.request_id = r.request_id OR o.withdrawn_request_id = r.request_id)
         OR EXISTS (SELECT 1 FROM display.scoreboard_odds_state st WHERE st.last_success_request_id = r.request_id)
       ) AS pinned_by_foreign_key,
       EXISTS (
         SELECT 1 FROM raw.acquisition_requests child
         WHERE child.parent_request_id = r.request_id
       ) AS referenced_by_parent
FROM (
  SELECT request_id, request_started_at, archive_status, s3_key, envelope_sha256,
         body_sha256, archived_at, http_status, parse_ok, endpoint_family
  FROM raw.acquisition_requests
  ORDER BY request_started_at, request_id
  LIMIT $1
) r
`.trim();

/**
 * Oldest keyset page. $1/$2 are the previous (request_started_at, request_id).
 * A blocked row stays in the table. The next execution continues from the
 * committed microsecond cursor, and a wrap starts again at the oldest row.
 */
export const ACQUISITION_RETENTION_SCAN_SQL = `
SELECT r.request_id,
       r.cursor_started_at,
       r.request_started_at,
       r.archive_status,
       r.s3_key,
       r.envelope_sha256,
       r.body_sha256,
       r.archived_at,
       r.http_status,
       r.parse_ok,
       r.endpoint_family,
       (
         EXISTS (SELECT 1 FROM display.scoreboard_games g WHERE g.games_request_id = r.request_id OR g.box_request_id = r.request_id)
         OR EXISTS (SELECT 1 FROM display.scoreboard_collector_state s WHERE s.last_games_request_id = r.request_id)
         OR EXISTS (SELECT 1 FROM display.scoreboard_game_odds o WHERE o.request_id = r.request_id OR o.withdrawn_request_id = r.request_id)
         OR EXISTS (SELECT 1 FROM display.scoreboard_odds_state st WHERE st.last_success_request_id = r.request_id)
       ) AS pinned_by_foreign_key,
       EXISTS (
         SELECT 1 FROM raw.acquisition_requests child
         WHERE child.parent_request_id = r.request_id
       ) AS referenced_by_parent
FROM (
  SELECT request_id,
         to_char(request_started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_started_at,
         request_started_at, archive_status, s3_key, envelope_sha256,
         body_sha256, archived_at, http_status, parse_ok, endpoint_family
  FROM raw.acquisition_requests
  WHERE request_started_at IS NOT NULL
    AND (
      $1::text IS NULL
      OR (to_char(request_started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), request_id)
         > ($1::text, $2::text)
    )
  ORDER BY request_started_at, request_id
  LIMIT $3
) r
`.trim();

export type AcquisitionDryRunStatus =
  | 'ELIGIBLE_VERIFIED'
  | 'BLOCKED_RETENTION_WINDOW'
  | 'BLOCKED_ARCHIVE_STATUS'
  | 'BLOCKED_MISSING_ARCHIVE'
  | 'BLOCKED_ARCHIVE_INTEGRITY'
  | 'BLOCKED_FOREIGN_KEY_REFERENCE'
  | 'BLOCKED_APPLICATION_REFERENCE'
  | 'BLOCKED_REPLAY_DEPENDENCY'
  | 'BLOCKED_INCOMPLETE_METADATA'
  | 'BLOCKED_UNKNOWN_CONTRACT';

export type AcquisitionRetentionCandidate = {
  requestId: string;
  requestStartedAt: string;
  archiveStatus: string | null;
  s3Key: string | null;
  envelopeSha256: string | null;
  bodySha256: string | null;
  archivedAt: string | null;
  httpStatus: number | null;
  parseOk: boolean | null;
  pinnedByForeignKey: boolean;
  referencedByParent: boolean;
  applicationReferencesClear: boolean | null;
  coldEvidence: ColdReplayEvidence | null;
  reconciliationPending: boolean | null;
  objectExists: boolean | null;
  archiveRequestId: string | null;
  contentVerified: boolean | null;
  envelopeChecksumMatches: boolean | null;
  bodyChecksumMatches: boolean | null;
};

export type AcquisitionDryRunDecision = {
  id: string;
  status: AcquisitionDryRunStatus;
  reason: string;
};

export type AcquisitionDryRunReport = {
  retentionDays: number;
  cutoff: string;
  batchLimit: number;
  examinedIds: string[];
  examined: number;
  counts: Record<AcquisitionDryRunStatus, number>;
  decisions: AcquisitionDryRunDecision[];
  deleted: 0;
  s3Writes: 0;
  estimatedEligibleBytes: number | null;
};

const STATUSES: AcquisitionDryRunStatus[] = [
  'ELIGIBLE_VERIFIED',
  'BLOCKED_RETENTION_WINDOW',
  'BLOCKED_ARCHIVE_STATUS',
  'BLOCKED_MISSING_ARCHIVE',
  'BLOCKED_ARCHIVE_INTEGRITY',
  'BLOCKED_FOREIGN_KEY_REFERENCE',
  'BLOCKED_APPLICATION_REFERENCE',
  'BLOCKED_REPLAY_DEPENDENCY',
  'BLOCKED_INCOMPLETE_METADATA',
  'BLOCKED_UNKNOWN_CONTRACT',
];

const ARCHIVE_STATUSES = new Set(['pending', 'archived', 'archive_failed', 'immutability_conflict']);

function emptyCounts(): Record<AcquisitionDryRunStatus, number> {
  return Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<AcquisitionDryRunStatus, number>;
}

function decision(id: string, status: AcquisitionDryRunStatus, reason: string): AcquisitionDryRunDecision {
  return { id, status, reason };
}

function coldEvidenceBlock(candidate: AcquisitionRetentionCandidate, now: Date): AcquisitionDryRunDecision | null {
  const evidence = candidate.coldEvidence;
  const id = candidate.requestId;
  if (!evidence || evidence.ok !== true || evidence.metadataMatches !== true || evidence.reason !== 'cold_replay_verified') {
    return decision(id, 'BLOCKED_REPLAY_DEPENDENCY', 'cold_evidence_absent');
  }
  const verifiedAt = Date.parse(evidence.verifiedAt);
  if (!Number.isFinite(verifiedAt) || verifiedAt > now.getTime() || now.getTime() - verifiedAt > ACQ_COLD_EVIDENCE_MAX_AGE_MS) {
    return decision(id, 'BLOCKED_REPLAY_DEPENDENCY', 'cold_evidence_expired');
  }
  if (
    evidence.requestId !== id ||
    evidence.providerKey !== candidate.s3Key ||
    evidence.envelopeSha256 !== candidate.envelopeSha256 ||
    evidence.bodySha256 !== candidate.bodySha256
  ) {
    return decision(id, 'BLOCKED_REPLAY_DEPENDENCY', 'cold_evidence_mismatch');
  }
  return null;
}

export function classifyAcquisitionRequest(
  candidate: AcquisitionRetentionCandidate,
  input: { now: Date; retentionDays?: number }
): AcquisitionDryRunDecision {
  const id = candidate.requestId;
  const retentionDays = input.retentionDays ?? ACQUISITION_RETENTION_DAYS;
  const cutoff = input.now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const started = Date.parse(candidate.requestStartedAt);
  if (!id || !Number.isFinite(started)) {
    return decision(id, 'BLOCKED_UNKNOWN_CONTRACT', 'identity_or_time_unreadable');
  }
  if (started >= cutoff) {
    return decision(id, 'BLOCKED_RETENTION_WINDOW', 'inside_retention_window');
  }
  if (!candidate.archiveStatus || !ARCHIVE_STATUSES.has(candidate.archiveStatus)) {
    return decision(id, 'BLOCKED_UNKNOWN_CONTRACT', 'archive_status_not_in_contract');
  }
  if (candidate.archiveStatus !== 'archived') {
    return decision(id, 'BLOCKED_ARCHIVE_STATUS', candidate.archiveStatus);
  }
  if (!candidate.s3Key || !candidate.envelopeSha256 || !candidate.archivedAt || candidate.parseOk !== true) {
    return decision(id, 'BLOCKED_INCOMPLETE_METADATA', 'archived_row_missing_required_metadata');
  }
  if (candidate.httpStatus != null && !candidate.bodySha256) {
    return decision(id, 'BLOCKED_INCOMPLETE_METADATA', 'response_missing_body_sha256');
  }
  if (candidate.pinnedByForeignKey) {
    return decision(id, 'BLOCKED_FOREIGN_KEY_REFERENCE', 'display_foreign_key');
  }
  if (candidate.referencedByParent || candidate.applicationReferencesClear !== true) {
    return decision(
      id,
      'BLOCKED_APPLICATION_REFERENCE',
      candidate.referencedByParent ? 'parent_request_id' : 'unresolved_application_reference'
    );
  }
  if (candidate.objectExists !== true) {
    return decision(id, 'BLOCKED_MISSING_ARCHIVE', 's3_object_not_verified');
  }
  if (candidate.archiveRequestId !== id) {
    return decision(id, 'BLOCKED_ARCHIVE_INTEGRITY', 'archive_identity_mismatch');
  }
  if (candidate.contentVerified !== true || candidate.envelopeChecksumMatches !== true || candidate.bodyChecksumMatches !== true) {
    return decision(id, 'BLOCKED_ARCHIVE_INTEGRITY', 'content_checksum_not_verified');
  }
  const evidenceBlock = coldEvidenceBlock(candidate, input.now);
  if (evidenceBlock) return evidenceBlock;
  if (candidate.reconciliationPending !== false) {
    return decision(id, 'BLOCKED_UNKNOWN_CONTRACT', 'reconciliation_unresolved');
  }
  return decision(id, 'ELIGIBLE_VERIFIED', 'retention_contract_satisfied');
}

function compareCandidates(left: AcquisitionRetentionCandidate, right: AcquisitionRetentionCandidate): number {
  if (left.requestStartedAt !== right.requestStartedAt) {
    return left.requestStartedAt < right.requestStartedAt ? -1 : 1;
  }
  return left.requestId < right.requestId ? -1 : left.requestId > right.requestId ? 1 : 0;
}

export function buildAcquisitionDryRunReport(
  candidates: readonly AcquisitionRetentionCandidate[],
  input: {
    now: Date;
    retentionDays?: number;
    batchLimit?: number;
    averageRowBytes?: number | null;
  }
): AcquisitionDryRunReport {
  const retentionDays = input.retentionDays ?? ACQUISITION_RETENTION_DAYS;
  const batchLimit = input.batchLimit ?? ACQUISITION_DRY_RUN_BATCH_LIMIT;
  if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > ACQUISITION_DRY_RUN_BATCH_LIMIT) {
    throw new Error('batch_limit_invalid');
  }
  const ordered = [...candidates].sort(compareCandidates).slice(0, batchLimit);
  const counts = emptyCounts();
  const decisions = ordered.map((candidate) => {
    const row = classifyAcquisitionRequest(candidate, { now: input.now, retentionDays });
    counts[row.status] += 1;
    return row;
  });
  const eligible = counts.ELIGIBLE_VERIFIED;
  const average = input.averageRowBytes;
  return {
    retentionDays,
    cutoff: new Date(input.now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString(),
    batchLimit,
    examinedIds: decisions.map((row) => row.id),
    examined: ordered.length,
    counts,
    decisions,
    deleted: 0,
    s3Writes: 0,
    estimatedEligibleBytes:
      average != null && Number.isFinite(average) && average >= 0 ? Math.round(average * eligible) : null,
  };
}

export type AcquisitionContentVerification = {
  objectExists: boolean;
  contentVerified: boolean;
  identityMatches: boolean;
  envelopeChecksumMatches: boolean;
  bodyChecksumMatches: boolean;
  reason: string;
};

/**
 * GetObject, gunzip, and recompute. A matching Head metadata pair is not
 * accepted here. The store's put path is not called.
 */
export async function verifyAcquisitionContent(
  store: AcqArchiveStore,
  candidate: { requestId: string; s3Key: string; envelopeSha256: string; bodySha256: string | null }
): Promise<AcquisitionContentVerification> {
  let env;
  try {
    env = await readArchivedEnvelope(store, candidate.s3Key);
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    const missing = message.startsWith('acquisition object not found');
    const checksum = message.startsWith('body checksum mismatch')
      || message.startsWith('envelope checksum mismatch')
      || message.startsWith('metadata claims a body');
    return {
      objectExists: !missing,
      contentVerified: false,
      identityMatches: false,
      envelopeChecksumMatches: false,
      bodyChecksumMatches: false,
      reason: missing ? 's3_object_not_verified' : checksum ? 'content_checksum_not_verified' : 'archive_read_failed',
    };
  }
  const identityMatches = env.identity.request_id === candidate.requestId;
  const envelopeChecksumMatches = envelopeSha256(env) === candidate.envelopeSha256;
  const bodyChecksumMatches = (env.response?.body_sha256 ?? null) === candidate.bodySha256;
  const contentVerified = identityMatches && envelopeChecksumMatches && bodyChecksumMatches;
  const reason = !identityMatches
    ? 'archive_identity_mismatch'
    : contentVerified
      ? 'content_checksum_verified'
      : 'content_checksum_not_verified';
  return {
    objectExists: true,
    contentVerified,
    identityMatches,
    envelopeChecksumMatches,
    bodyChecksumMatches,
    reason,
  };
}

export type AcquisitionDeleteRefusal = {
  authorized: false;
  deleted: 0;
  s3Writes: 0;
  reason: string;
};

/**
 * Always refuses. A fresh manifest, a matching digest, and a generic flag
 * are not a delete. The append-only trigger is still the database rule.
 */
export function authorizeAcquisitionDeletion(input: {
  now: Date;
  expiresAt: string;
  digestMatches: boolean;
  rowsStillMatch: boolean;
  referencesStillClear: boolean;
  foreignKeyViolation: boolean;
  batchSize: number;
  envFlag?: string;
}): AcquisitionDeleteRefusal {
  const expires = Date.parse(input.expiresAt);
  if (!Number.isFinite(expires) || expires <= input.now.getTime()) {
    return { authorized: false, deleted: 0, s3Writes: 0, reason: 'manifest_expired' };
  }
  if (!input.digestMatches) {
    return { authorized: false, deleted: 0, s3Writes: 0, reason: 'manifest_digest_mismatch' };
  }
  if (!input.rowsStillMatch) {
    return { authorized: false, deleted: 0, s3Writes: 0, reason: 'candidate_changed' };
  }
  if (!input.referencesStillClear) {
    return { authorized: false, deleted: 0, s3Writes: 0, reason: 'reference_created_after_selection' };
  }
  if (input.foreignKeyViolation) {
    return { authorized: false, deleted: 0, s3Writes: 0, reason: 'foreign_key_violation' };
  }
  if (!Number.isInteger(input.batchSize) || input.batchSize < 1 || input.batchSize > ACQUISITION_DRY_RUN_BATCH_LIMIT) {
    return { authorized: false, deleted: 0, s3Writes: 0, reason: 'batch_limit_exceeded' };
  }
  if (input.envFlag === '1') {
    return { authorized: false, deleted: 0, s3Writes: 0, reason: 'generic_flag_is_not_authorization' };
  }
  return { authorized: false, deleted: 0, s3Writes: 0, reason: 'destructive_execution_not_enabled' };
}
