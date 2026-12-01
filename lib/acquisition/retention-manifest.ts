/**
 * Claim passed to the restricted Postgres expiration function.
 *
 * The checksum is not authorization. The function re-reads locked rows and
 * refuses a claim that does not match them. Only court_context_retention may
 * execute that function. ColdReplayEvidence stays a read-only classifier input.
 */

import { createHash, randomUUID } from 'node:crypto';
import { ACQ_COLD_EVIDENCE_MAX_AGE_MS } from '@/lib/acquisition/cold-verify';
import { type AcqLedgerColdRecord } from '@/lib/acquisition/cold-ledger';
import { ACQUISITION_DRY_RUN_BATCH_LIMIT } from '@/lib/acquisition/retention-dry-run';

export const ACQ_RETENTION_MANIFEST_VERSION = 'acq-retention-manifest.v1';
export const ACQ_RETENTION_MANIFEST_SCOPE = 'raw.acquisition_requests';
export const ACQ_RETENTION_MAX_BATCH = ACQUISITION_DRY_RUN_BATCH_LIMIT;
export const ACQ_RETENTION_MAX_AGE_MS = ACQ_COLD_EVIDENCE_MAX_AGE_MS;

const SECRET_TEXT = /(?:bearer\s+\S|postgres:\/\/|AKIA[0-9A-Z]{16}|(?:api[_-]?key|secret|password)\s*[=:])/i;

export class RetentionManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetentionManifestError';
  }
}

export type RetentionManifestItem = {
  request_id: string;
  ledger_sha256: string;
  cold_key: string;
  cold_sha256: string;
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
  archive_status: string;
  archive_error: string | null;
  s3_key: string;
  body_sha256: string | null;
  body_bytes: number | null;
  envelope_sha256: string;
  archived_at: string | null;
  created_at: string;
  collector_name: string;
  collector_version: string;
  application_references_clear: true;
  reconciliation_pending: false;
};

export type RetentionManifest = {
  schema_version: typeof ACQ_RETENTION_MANIFEST_VERSION;
  manifest_id: string;
  created_at: string;
  expires_at: string;
  scope: typeof ACQ_RETENTION_MANIFEST_SCOPE;
  max_batch: typeof ACQ_RETENTION_MAX_BATCH;
  items: RetentionManifestItem[];
};

/** Preserved error text that looks like a credential stays in the ledger and blocks expiration. */
export function suspectedCredential(record: Pick<AcqLedgerColdRecord, 'transport_error' | 'parse_error' | 'archive_error' | 'endpoint_path'>): boolean {
  return [record.transport_error, record.parse_error, record.archive_error, record.endpoint_path].some(
    (value) => value != null && SECRET_TEXT.test(value)
  );
}

export function retentionManifestItem(
  record: AcqLedgerColdRecord,
  proof: { ledgerSha256: string; coldKey: string; coldSha256: string }
): RetentionManifestItem {
  return {
    request_id: record.request_id,
    ledger_sha256: proof.ledgerSha256,
    cold_key: proof.coldKey,
    cold_sha256: proof.coldSha256,
    pull_run_id: record.pull_run_id,
    parent_request_id: record.parent_request_id,
    provider: record.provider,
    league: record.league,
    endpoint_family: record.endpoint_family,
    endpoint_path: record.endpoint_path,
    scope_kind: record.scope_kind,
    scope_id: record.scope_id,
    season: record.season,
    season_type_requested: record.season_type_requested,
    page_index: record.page_index,
    attempt: record.attempt,
    controller_enqueued_at: record.controller_enqueued_at,
    request_started_at: record.request_started_at,
    response_received_at: record.response_received_at,
    body_completed_at: record.body_completed_at,
    http_status: record.http_status,
    transport_error: record.transport_error,
    parse_ok: record.parse_ok,
    parse_error: record.parse_error,
    archive_status: record.archive_status,
    archive_error: record.archive_error,
    s3_key: record.s3_key,
    body_sha256: record.body_sha256,
    body_bytes: record.body_bytes,
    envelope_sha256: record.envelope_sha256,
    archived_at: record.archived_at,
    created_at: record.created_at,
    collector_name: record.collector_name,
    collector_version: record.collector_version,
    application_references_clear: true,
    reconciliation_pending: false,
  };
}

export function buildRetentionManifest(items: RetentionManifestItem[], now: Date, manifestId = randomUUID()): RetentionManifest {
  if (items.length < 1 || items.length > ACQ_RETENTION_MAX_BATCH) throw new RetentionManifestError('batch_limit_exceeded');
  const created = now.getTime();
  return {
    schema_version: ACQ_RETENTION_MANIFEST_VERSION,
    manifest_id: manifestId,
    created_at: new Date(created).toISOString(),
    expires_at: new Date(created + ACQ_RETENTION_MAX_AGE_MS - 1000).toISOString(),
    scope: ACQ_RETENTION_MANIFEST_SCOPE,
    max_batch: ACQ_RETENTION_MAX_BATCH,
    items,
  };
}

export function retentionManifestSha256(manifest: RetentionManifest): string {
  return createHash('sha256').update(JSON.stringify(manifest), 'utf8').digest('hex');
}
