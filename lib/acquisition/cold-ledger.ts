/**
 * Cold copy of one raw.acquisition_requests row.
 *
 * The provider envelope does not store parse_ok, parse_error, archive_status,
 * archive_error, archived_at, or created_at. This object does. It does not
 * contain the provider body or request headers. The body stays at s3_key.
 *
 * Lookup is one object whose key is the request id. Nothing lists the bucket.
 * Publication is create-only. A second put of the same bytes is a no-op. A
 * different body at the same id is a conflict and is not written.
 *
 * ops-ledger/version=ops-ledger-archive.v1/ is a props-operations dump
 * (operation_id + one jsonb document). It has no request-id lookup, so this
 * version does not write into that prefix.
 */

import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync, type ZlibOptions } from 'node:zlib';
import { AcqObjectTooLargeError, type AcqArchiveStore } from '@/lib/acquisition/archive';
import { idToken } from '@/lib/acquisition/keys';

export const ACQ_LEDGER_COLD_VERSION = 'acq-ledger-cold.v1';
export const ACQ_LEDGER_COLD_PREFIX = 'ops-ledger/version=acq-ledger-cold.v1/';
/** Refuse a cold object whose compressed bytes exceed this. A ledger row is a few kilobytes. */
export const ACQ_LEDGER_COLD_MAX_BYTES = 256 * 1024;
/**
 * Refuse gzip that expands past this. The compressed cap does not stop a small
 * bomb. This limit is only for cold ledger metadata, not provider archives.
 */
export const ACQ_LEDGER_COLD_MAX_UNCOMPRESSED_BYTES = 1024 * 1024;

const HEX64 = /^[0-9a-f]{64}$/;
const ARCHIVE_STATUSES = new Set(['pending', 'archived', 'archive_failed', 'immutability_conflict']);

export const ACQ_LEDGER_COLD_FIELDS = [
  'schema_version',
  'request_id',
  'pull_run_id',
  'parent_request_id',
  'provider',
  'league',
  'endpoint_family',
  'endpoint_path',
  'scope_kind',
  'scope_id',
  'season',
  'season_type_requested',
  'page_index',
  'attempt',
  'controller_enqueued_at',
  'request_started_at',
  'response_received_at',
  'body_completed_at',
  'http_status',
  'transport_error',
  'parse_ok',
  'parse_error',
  'archive_status',
  'archive_error',
  's3_key',
  'body_sha256',
  'body_bytes',
  'envelope_sha256',
  'archived_at',
  'created_at',
  'collector_name',
  'collector_version',
] as const;

export type AcqLedgerColdRecord = {
  schema_version: typeof ACQ_LEDGER_COLD_VERSION;
  request_id: string;
  pull_run_id: string;
  parent_request_id: string | null;
  provider: string;
  league: string;
  endpoint_family: string;
  endpoint_path: string;
  scope_kind: string;
  scope_id: string;
  season: number | null;
  season_type_requested: string | null;
  page_index: number;
  attempt: number;
  controller_enqueued_at: string | null;
  request_started_at: string;
  response_received_at: string | null;
  body_completed_at: string | null;
  http_status: number | null;
  transport_error: string | null;
  parse_ok: boolean | null;
  parse_error: string | null;
  archive_status: 'pending' | 'archived' | 'archive_failed' | 'immutability_conflict';
  archive_error: string | null;
  s3_key: string;
  body_sha256: string | null;
  body_bytes: number | null;
  envelope_sha256: string;
  archived_at: string | null;
  created_at: string;
  collector_name: string;
  collector_version: string;
};

export function acquisitionColdKey(requestId: string): string {
  return `${ACQ_LEDGER_COLD_PREFIX}request_id=${idToken('request_id', requestId)}.json.gz`;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return value;
}

/** Copies the ledger columns only. Extra fields, including headers, are dropped. */
export function canonicalizeAcquisitionColdRecord(input: AcqLedgerColdRecord): {
  record: AcqLedgerColdRecord;
  canonical: string;
  sha256: string;
} {
  const requestId = text(input.request_id);
  const pullRunId = text(input.pull_run_id);
  const provider = text(input.provider);
  const league = text(input.league);
  const family = text(input.endpoint_family);
  const path = text(input.endpoint_path);
  const scopeKind = text(input.scope_kind);
  const scopeId = text(input.scope_id);
  const started = timestamp(input.request_started_at);
  const created = timestamp(input.created_at);
  const archiveStatus = text(input.archive_status);
  const envelope = text(input.envelope_sha256);
  const s3Key = text(input.s3_key);
  const collectorName = text(input.collector_name);
  const collectorVersion = text(input.collector_version);
  if (input.schema_version !== ACQ_LEDGER_COLD_VERSION) throw new Error('unsupported_schema');
  if (!requestId || !pullRunId || !provider || !league || !family || !path || !scopeKind || !scopeId) {
    throw new Error('incomplete_record');
  }
  idToken('request_id', requestId);
  idToken('pull_run_id', pullRunId);
  if (!started || !created || !archiveStatus || !ARCHIVE_STATUSES.has(archiveStatus)) throw new Error('incomplete_record');
  if (!envelope || !HEX64.test(envelope) || !s3Key || !collectorName || !collectorVersion) throw new Error('incomplete_record');
  if (archiveStatus === 'archived' && !timestamp(input.archived_at)) throw new Error('incomplete_record');
  const page = integer(input.page_index);
  const attempt = integer(input.attempt);
  if (page == null || page < 0 || page > 9999 || attempt == null || attempt < 1) throw new Error('incomplete_record');
  const bodySha = input.body_sha256 == null ? null : text(input.body_sha256);
  if (input.body_sha256 != null && (bodySha == null || !HEX64.test(bodySha))) throw new Error('incomplete_record');
  if (input.parse_ok != null && typeof input.parse_ok !== 'boolean') throw new Error('incomplete_record');
  const season = input.season == null ? null : integer(input.season);
  if (input.season != null && season == null) throw new Error('incomplete_record');
  const httpStatus = input.http_status == null ? null : integer(input.http_status);
  if (input.http_status != null && httpStatus == null) throw new Error('incomplete_record');
  const bodyBytes = input.body_bytes == null ? null : integer(input.body_bytes);
  if (input.body_bytes != null && (bodyBytes == null || bodyBytes < 0)) throw new Error('incomplete_record');

  const record: AcqLedgerColdRecord = {
    schema_version: ACQ_LEDGER_COLD_VERSION,
    request_id: requestId,
    pull_run_id: pullRunId,
    parent_request_id: input.parent_request_id == null ? null : text(input.parent_request_id),
    provider,
    league,
    endpoint_family: family,
    endpoint_path: path,
    scope_kind: scopeKind,
    scope_id: scopeId,
    season,
    season_type_requested: input.season_type_requested == null ? null : text(input.season_type_requested),
    page_index: page,
    attempt,
    controller_enqueued_at: input.controller_enqueued_at == null ? null : timestamp(input.controller_enqueued_at),
    request_started_at: started,
    response_received_at: input.response_received_at == null ? null : timestamp(input.response_received_at),
    body_completed_at: input.body_completed_at == null ? null : timestamp(input.body_completed_at),
    http_status: httpStatus,
    transport_error: input.transport_error == null ? null : text(input.transport_error),
    parse_ok: input.parse_ok,
    parse_error: input.parse_error == null ? null : text(input.parse_error),
    archive_status: archiveStatus as AcqLedgerColdRecord['archive_status'],
    archive_error: input.archive_error == null ? null : text(input.archive_error),
    s3_key: s3Key,
    body_sha256: bodySha,
    body_bytes: bodyBytes,
    envelope_sha256: envelope,
    archived_at: input.archived_at == null ? null : timestamp(input.archived_at),
    created_at: created,
    collector_name: collectorName,
    collector_version: collectorVersion,
  };
  const canonical = stableStringify(record);
  return { record, canonical, sha256: sha256Hex(canonical) };
}

export type ColdRecordRead =
  | { status: 'ok'; record: AcqLedgerColdRecord; sha256: string; key: string }
  | { status: 'not_found'; key: string }
  | { status: 'missing_metadata'; key: string }
  | { status: 'invalid_metadata'; key: string }
  | { status: 'unsupported_schema'; key: string };

export async function readAcquisitionColdRecord(store: AcqArchiveStore, requestId: string): Promise<ColdRecordRead> {
  const key = acquisitionColdKey(requestId);
  let obj: { body: Buffer; metadata: Record<string, string> } | null;
  try {
    obj = await store.get(key, { maxBytes: ACQ_LEDGER_COLD_MAX_BYTES });
  } catch (err) {
    if (err instanceof AcqObjectTooLargeError) return { status: 'invalid_metadata', key };
    throw err;
  }
  if (!obj) return { status: 'not_found', key };
  if (obj.body.length > ACQ_LEDGER_COLD_MAX_BYTES) return { status: 'invalid_metadata', key };
  const metaSha = obj.metadata['ledger-sha256'];
  if (!metaSha) return { status: 'missing_metadata', key };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(
      gunzipSync(obj.body, { maxOutputLength: ACQ_LEDGER_COLD_MAX_UNCOMPRESSED_BYTES }).toString('utf8')
    ) as Record<string, unknown>;
  } catch {
    return { status: 'invalid_metadata', key };
  }
  if (typeof parsed.schema_version === 'string' && parsed.schema_version !== ACQ_LEDGER_COLD_VERSION) {
    return { status: 'unsupported_schema', key };
  }
  try {
    const canonical = canonicalizeAcquisitionColdRecord(parsed as AcqLedgerColdRecord);
    if (canonical.sha256 !== metaSha || canonical.record.request_id !== requestId) {
      return { status: 'invalid_metadata', key };
    }
    return { status: 'ok', record: canonical.record, sha256: canonical.sha256, key };
  } catch (err) {
    if (err instanceof Error && err.message === 'unsupported_schema') return { status: 'unsupported_schema', key };
    return { status: 'invalid_metadata', key };
  }
}

export type ColdPublishResult =
  | { status: 'created' | 'identical'; key: string; sha256: string }
  | { status: 'conflict'; key: string }
  | { status: 'rejected'; reason: string };

export async function publishAcquisitionColdRecord(
  store: AcqArchiveStore,
  input: AcqLedgerColdRecord
): Promise<ColdPublishResult> {
  let canonical: ReturnType<typeof canonicalizeAcquisitionColdRecord>;
  try {
    canonical = canonicalizeAcquisitionColdRecord(input);
  } catch (err) {
    return { status: 'rejected', reason: err instanceof Error ? err.message : 'incomplete_record' };
  }
  const key = acquisitionColdKey(canonical.record.request_id);
  const put = await store.putIfAbsent({
    key,
    body: gzipSync(Buffer.from(canonical.canonical, 'utf8'), { mtime: 0 } as ZlibOptions & { mtime: number }),
    metadata: {
      'ledger-sha256': canonical.sha256,
      'request-id': canonical.record.request_id,
      'schema-version': ACQ_LEDGER_COLD_VERSION,
    },
    contentType: 'application/json',
    contentEncoding: 'gzip',
  });
  const read = await readAcquisitionColdRecord(store, canonical.record.request_id);
  if (read.status === 'ok' && read.sha256 === canonical.sha256) {
    return { status: put === 'created' ? 'created' : 'identical', key, sha256: canonical.sha256 };
  }
  return { status: 'conflict', key };
}
