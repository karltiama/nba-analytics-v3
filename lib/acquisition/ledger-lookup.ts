/**
 * Primary-key read of raw.acquisition_requests.
 *
 * request_id is the primary key, so this is one index lookup, not a table
 * scan. One statement, so a pooled query keeps the lookup on one connection.
 * A thrown query is AcquisitionLedgerLookupError. An empty result is null.
 * Those are not the same outcome.
 *
 * Timestamps are formatted in SQL with microsecond digits so the canonical
 * checksum does not depend on the driver turning them into Date objects.
 * body_bytes is bigint and comes back as text. Values that do not fit in a
 * safe integer are rejected instead of rounded.
 */

import { idToken } from '@/lib/acquisition/keys';
import { ACQ_LEDGER_COLD_VERSION, type AcqLedgerColdRecord } from '@/lib/acquisition/cold-ledger';

export class AcquisitionLedgerLookupError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AcquisitionLedgerLookupError';
  }
}

/** A stored row that cannot form a cold record. Query and permission failures use a different message. */
export function isIncompleteAcquisitionRecord(err: unknown): err is AcquisitionLedgerLookupError {
  return err instanceof AcquisitionLedgerLookupError && err.message.startsWith('invalid ') && err.message !== 'invalid request_id';
}

export type AcqLedgerLookupClient = {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
};

const TIMESTAMP = `to_char(%I AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function timestampExpr(column: string): string {
  return TIMESTAMP.replace('%I', column);
}

export const ACQ_LEDGER_LOOKUP_SQL = `
SELECT request_id,
       pull_run_id,
       parent_request_id,
       provider,
       league,
       endpoint_family,
       endpoint_path,
       scope_kind,
       scope_id,
       season,
       season_type_requested,
       page_index,
       attempt,
       ${timestampExpr('controller_enqueued_at')} AS controller_enqueued_at,
       ${timestampExpr('request_started_at')} AS request_started_at,
       ${timestampExpr('response_received_at')} AS response_received_at,
       ${timestampExpr('body_completed_at')} AS body_completed_at,
       http_status,
       transport_error,
       body_sha256,
       body_bytes::text AS body_bytes,
       envelope_sha256,
       s3_key,
       archive_status,
       ${timestampExpr('archived_at')} AS archived_at,
       archive_error,
       parse_ok,
       parse_error,
       collector_name,
       collector_version,
       ${timestampExpr('created_at')} AS created_at
FROM raw.acquisition_requests
WHERE request_id = $1
`.trim();

function requiredText(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new AcquisitionLedgerLookupError(`invalid ${field}`);
  }
  return value;
}

function optionalText(row: Record<string, unknown>, field: string): string | null {
  const value = row[field];
  if (value == null) return null;
  if (typeof value !== 'string') throw new AcquisitionLedgerLookupError(`invalid ${field}`);
  return value;
}

function safeInteger(value: unknown, field: string): number | null {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && String(parsed) === value) return parsed;
  }
  throw new AcquisitionLedgerLookupError(`invalid ${field}`);
}

function parseFlag(value: unknown): boolean | null {
  if (value == null) return null;
  if (typeof value === 'boolean') return value;
  throw new AcquisitionLedgerLookupError('invalid parse_ok');
}

export function coldRecordFromLookupRow(row: Record<string, unknown>): AcqLedgerColdRecord {
  const archiveStatus = requiredText(row, 'archive_status');
  if (
    archiveStatus !== 'pending' &&
    archiveStatus !== 'archived' &&
    archiveStatus !== 'archive_failed' &&
    archiveStatus !== 'immutability_conflict'
  ) {
    throw new AcquisitionLedgerLookupError('invalid archive_status');
  }
  return {
    schema_version: ACQ_LEDGER_COLD_VERSION,
    request_id: requiredText(row, 'request_id'),
    pull_run_id: requiredText(row, 'pull_run_id'),
    parent_request_id: optionalText(row, 'parent_request_id'),
    provider: requiredText(row, 'provider'),
    league: requiredText(row, 'league'),
    endpoint_family: requiredText(row, 'endpoint_family'),
    endpoint_path: requiredText(row, 'endpoint_path'),
    scope_kind: requiredText(row, 'scope_kind'),
    scope_id: requiredText(row, 'scope_id'),
    season: safeInteger(row.season, 'season'),
    season_type_requested: optionalText(row, 'season_type_requested'),
    page_index: (() => {
      const page = safeInteger(row.page_index, 'page_index');
      if (page == null) throw new AcquisitionLedgerLookupError('invalid page_index');
      return page;
    })(),
    attempt: (() => {
      const attempt = safeInteger(row.attempt, 'attempt');
      if (attempt == null) throw new AcquisitionLedgerLookupError('invalid attempt');
      return attempt;
    })(),
    controller_enqueued_at: optionalText(row, 'controller_enqueued_at'),
    request_started_at: requiredText(row, 'request_started_at'),
    response_received_at: optionalText(row, 'response_received_at'),
    body_completed_at: optionalText(row, 'body_completed_at'),
    http_status: safeInteger(row.http_status, 'http_status'),
    transport_error: optionalText(row, 'transport_error'),
    body_sha256: optionalText(row, 'body_sha256'),
    body_bytes: safeInteger(row.body_bytes, 'body_bytes'),
    envelope_sha256: requiredText(row, 'envelope_sha256'),
    s3_key: requiredText(row, 's3_key'),
    archive_status: archiveStatus,
    archived_at: optionalText(row, 'archived_at'),
    archive_error: optionalText(row, 'archive_error'),
    parse_ok: parseFlag(row.parse_ok),
    parse_error: optionalText(row, 'parse_error'),
    collector_name: requiredText(row, 'collector_name'),
    collector_version: requiredText(row, 'collector_version'),
    created_at: requiredText(row, 'created_at'),
  };
}

export async function lookupAcquisitionRequest(
  client: AcqLedgerLookupClient,
  requestId: string
): Promise<AcqLedgerColdRecord | null> {
  let id: string;
  try {
    id = idToken('request_id', requestId);
  } catch (err) {
    throw new AcquisitionLedgerLookupError('invalid request_id', { cause: err });
  }
  let result: { rows: readonly Record<string, unknown>[] };
  try {
    result = await client.query(ACQ_LEDGER_LOOKUP_SQL, [id]);
  } catch (err) {
    if (err instanceof AcquisitionLedgerLookupError) throw err;
    throw new AcquisitionLedgerLookupError('acquisition ledger lookup failed', { cause: err });
  }
  if (result.rows.length === 0) return null;
  if (result.rows.length > 1) throw new AcquisitionLedgerLookupError('acquisition ledger lookup returned more than one row');
  const record = coldRecordFromLookupRow(result.rows[0]!);
  return record;
}
