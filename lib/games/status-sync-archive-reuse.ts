/**
 * Identical-body reuse for game-status acquisition only.
 *
 * The fresh BallDontLie response is already in memory. This module decides
 * whether that response is the same archived body as a recent ledger row.
 * It does not fetch, and it does not write.
 *
 * Lookup uses acquisition_requests_family_observed_idx
 * (provider, endpoint_family, response_received_at): equality on the first two
 * columns, then the index order, then LIMIT. There is no migration.
 * Rows older than the limit are not candidates. Missing them creates a new
 * archive, which is the pre-flag behavior.
 */

import { GAME_STATUS_MAX_PAGES } from '@/lib/ops/storage-growth-bounds';

export const GAME_STATUS_REUSE_IDENTICAL_ARCHIVE_ENV = 'GAME_STATUS_REUSE_IDENTICAL_ARCHIVE';

/**
 * Two frequent cycles (3 pages each) plus two extra rows for a retry pair
 * that landed in the same family between those cycles.
 */
export const GAME_STATUS_REUSE_LOOKUP_LIMIT = GAME_STATUS_MAX_PAGES * 2 + 2;

const HEX64 = /^[0-9a-f]{64}$/;
const ACQ_ZONE = /\/entity=acq_[a-z0-9_]+\//;

export function reuseIdenticalArchiveEnabled(
  env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE?: string } | undefined
): boolean {
  return env?.GAME_STATUS_REUSE_IDENTICAL_ARCHIVE === '1';
}

export type RecentArchivedAttempt = {
  request_id: string;
  provider: string;
  endpoint_family: string;
  scope_kind: string;
  scope_id: string;
  page_index: number;
  body_sha256: string | null;
  http_status: number | null;
  archive_status: string;
  s3_key: string | null;
  envelope_sha256: string | null;
  parse_ok: boolean | null;
};

export type FreshAttemptIdentity = {
  provider: string;
  endpointFamily: string;
  scopeKind: string;
  scopeId: string;
  pageIndex: number;
  bodySha256: string | null;
  httpStatus: number | null;
};

export type AcqLookupClient = {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;
};

/**
 * Newest response_received_at first. Null observation times are excluded so
 * DESC does not surface them (PostgreSQL otherwise sorts nulls first).
 */
export const RECENT_ARCHIVED_ATTEMPTS_SQL = `select request_id, provider, endpoint_family, scope_kind, scope_id, page_index,
       body_sha256, http_status, archive_status, s3_key, envelope_sha256, parse_ok
from raw.acquisition_requests
where provider = $1
  and endpoint_family = $2
  and response_received_at is not null
order by response_received_at desc
limit $3`;

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function integer(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

/** Drops a malformed row. A bad row is not a lookup failure. */
export function recentArchivedAttemptFromRow(row: Record<string, unknown>): RecentArchivedAttempt | null {
  const requestId = text(row.request_id);
  const provider = text(row.provider);
  const endpointFamily = text(row.endpoint_family);
  const scopeKind = text(row.scope_kind);
  const scopeId = text(row.scope_id);
  const pageIndex = integer(row.page_index);
  if (!requestId || !provider || !endpointFamily || !scopeKind || !scopeId || pageIndex == null) return null;
  const httpStatus = row.http_status == null ? null : integer(row.http_status);
  if (row.http_status != null && httpStatus == null) return null;
  return {
    request_id: requestId,
    provider,
    endpoint_family: endpointFamily,
    scope_kind: scopeKind,
    scope_id: scopeId,
    page_index: pageIndex,
    body_sha256: text(row.body_sha256),
    http_status: httpStatus,
    archive_status: text(row.archive_status) ?? '',
    s3_key: text(row.s3_key),
    envelope_sha256: text(row.envelope_sha256),
    parse_ok: row.parse_ok === true ? true : row.parse_ok === false ? false : null,
  };
}

export async function loadRecentArchivedAttempts(
  client: AcqLookupClient,
  input: { provider: string; endpointFamily: string }
): Promise<RecentArchivedAttempt[]> {
  const result = await client.query(RECENT_ARCHIVED_ATTEMPTS_SQL, [
    input.provider,
    input.endpointFamily,
    GAME_STATUS_REUSE_LOOKUP_LIMIT,
  ]);
  const attempts: RecentArchivedAttempt[] = [];
  for (const row of result.rows) {
    const parsed = recentArchivedAttemptFromRow(row);
    if (parsed) attempts.push(parsed);
  }
  return attempts;
}

/**
 * Newest matching row wins. The row must already be a complete archived
 * HTTP 200 whose body hash equals the fresh response. Scope is the query
 * identity (path and parameters), not the body. A different scope with the
 * same bytes is not a match. Pending, failed, and conflicting rows are not
 * matches. A missing or non-acq s3 key is not a match.
 */
export function reuseIdenticalArchivedAttempt(
  fresh: FreshAttemptIdentity,
  recent: readonly RecentArchivedAttempt[]
): RecentArchivedAttempt | null {
  if (fresh.httpStatus !== 200) return null;
  if (!fresh.bodySha256 || !HEX64.test(fresh.bodySha256)) return null;
  for (const row of recent) {
    if (row.provider !== fresh.provider) continue;
    if (row.endpoint_family !== fresh.endpointFamily) continue;
    if (row.scope_kind !== fresh.scopeKind) continue;
    if (row.scope_id !== fresh.scopeId) continue;
    if (row.page_index !== fresh.pageIndex) continue;
    if (row.archive_status !== 'archived') continue;
    if (row.parse_ok !== true) continue;
    if (row.http_status !== 200) continue;
    if (row.body_sha256 !== fresh.bodySha256) continue;
    if (!row.s3_key || !ACQ_ZONE.test(row.s3_key)) continue;
    if (!row.envelope_sha256 || !HEX64.test(row.envelope_sha256)) continue;
    return row;
  }
  return null;
}
