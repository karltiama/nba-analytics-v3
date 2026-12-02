/**
 * Isolated retention runner.
 *
 * Postgres does not call TypeScript and does not open a connection to S3.
 * This process verifies the cold object and the provider object, then asks
 * raw.expire_acquisition_requests to lock and delete. The function commits
 * only the rows whose locked columns still match the manifest. After commit,
 * this process replays each deleted id from cold storage. A replay failure
 * stops later batches. Production execute is a separate fail-closed target.
 * There is no schedule.
 *
 * The gap that remains: S3 is not in the database transaction. Postgres never
 * opens a network connection to object storage, so there is no two-phase
 * commit. The runner checks the objects before BEGIN. The function then locks
 * the rows and aborts the whole batch if any locked column changed. After
 * COMMIT, the runner reads the same create-only keys. A later delete or
 * rewrite by another principal fails that replay and stops the next batch.
 * The committed rows are already gone. Production IAM has to keep those keys
 * create-only; this milestone does not change it.
 */

import type { AcqArchiveStore } from '@/lib/acquisition/archive';
import { canonicalizeAcquisitionColdRecord, publishAcquisitionColdRecord } from '@/lib/acquisition/cold-ledger';
import { verifyColdAcquisition } from '@/lib/acquisition/cold-verify';
import { isIncompleteAcquisitionRecord, lookupAcquisitionRequest, type AcqLedgerLookupClient } from '@/lib/acquisition/ledger-lookup';
import { resolveAcquisitionReplay } from '@/lib/acquisition/replay';
import {
  ACQUISITION_RETENTION_DAYS,
  ACQUISITION_RETENTION_MAX_BATCHES,
  ACQUISITION_RETENTION_SCAN_SQL,
  ACQUISITION_SCAN_MAX_MS,
  ACQUISITION_SCAN_MAX_PAGES,
  ACQUISITION_SCAN_MAX_QUERIES,
  ACQUISITION_SCAN_MAX_ROWS,
  ACQUISITION_SCAN_PAGE_SIZE,
  classifyAcquisitionRequest,
  verifyAcquisitionContent,
  type AcquisitionRetentionCandidate,
} from '@/lib/acquisition/retention-dry-run';
import {
  buildRetentionManifest,
  retentionManifestItem,
  suspectedCredential,
  type RetentionManifest,
} from '@/lib/acquisition/retention-manifest';
import { assertProductionRetentionExecute } from '@/lib/acquisition/retention-production';
import { RetentionExecutionError } from '@/lib/acquisition/retention-production';
import {
  ACQUISITION_S3_MAX_PUTS,
  ACQUISITION_S3_MAX_READS,
  ACQUISITION_SCHEDULED_MAX_DELETES,
  RetentionRunStop,
  assertWithinExecutionDeadline,
  withExecutionDeadline,
  type RetentionCursor,
} from '@/lib/acquisition/retention-progress';
import {
  STORAGE_BENCH_BUCKET,
  assertStorageBenchConfig,
  assertStorageItConfig,
  isStorageBenchDatabase,
  type StorageItConfig,
} from '@/lib/acquisition/storage-it';

export { RetentionExecutionError };

export type RetentionRunReport = {
  deletedIds: string[];
  blocked: { id: string; reason: string }[];
  replayed: { id: string; ledgerSha256: string; envelopeSha256: string; bodySha256: string | null }[];
  stopped: boolean;
  batches: number;
  cursor: RetentionCursor | null;
  wrapped: boolean;
  stopReason: 'execution_deadline' | 's3_budget' | 'integrity' | null;
  scanQueries: number;
  scanQueryMs: number;
};

const RETENTION_ID_SELECT_SQL = `
SELECT r.request_id,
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
FROM raw.acquisition_requests r
WHERE r.request_id = ANY($1::text[])
ORDER BY r.request_id
`.trim();

type SqlClient = AcqLedgerLookupClient & {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[]; rowCount?: number | null }>;
};

function requireOptIn(config: StorageItConfig) {
  if (isStorageBenchDatabase(config.pgDatabase) || config.s3Bucket === STORAGE_BENCH_BUCKET) assertStorageBenchConfig(config);
  else assertStorageItConfig(config);
  if (process.env.COURT_CONTEXT_STORAGE_IT !== '1') {
    throw new RetentionExecutionError('retention execution is not enabled');
  }
}

export async function commitFencedRetentionDeletion(
  client: SqlClient,
  manifest: RetentionManifest,
  leaseToken: string | null,
  requireLease: boolean,
): Promise<string[]> {
  if (requireLease && !leaseToken) {
    throw new RetentionExecutionError('production deletion requires the current lease');
  }
  await client.query('BEGIN');
  try {
    if (leaseToken) {
      await client.query('SELECT raw.assert_acquisition_retention_lease($1::text)', [leaseToken]);
    }
    const result = await client.query('SELECT raw.expire_acquisition_requests($1::jsonb) AS result', [JSON.stringify(manifest)]);
    const payload = result.rows[0]?.result as { deleted?: string[]; count?: number } | undefined;
    const deleted = payload?.deleted ?? [];
    if (payload?.count !== manifest.items.length || deleted.length !== manifest.items.length) {
      throw new RetentionExecutionError('candidate_changed');
    }
    await client.query('COMMIT');
    return deleted;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

export async function runIsolatedAcquisitionRetention(input: {
  config: StorageItConfig;
  reader: SqlClient;
  retention: SqlClient;
  store: AcqArchiveStore;
  now?: Date;
  maxBatches?: number;
  batchSize?: number;
  onlyIds?: readonly string[];
  target?: 'isolated' | 'production';
  env?: NodeJS.ProcessEnv;
  beforeColdReplay?: (deletedIds: readonly string[]) => Promise<void>;
  cursor?: RetentionCursor | null;
  deadlineAt?: number;
  leaseToken?: string | null;
}): Promise<RetentionRunReport> {
  if (input.target === 'production') assertProductionRetentionExecute(input.config, input.env ?? process.env);
  else requireOptIn(input.config);
  const batchSize = input.batchSize ?? 25;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 25) throw new RetentionExecutionError('batch_limit_exceeded');
  if (input.onlyIds && input.onlyIds.length > 25) throw new RetentionExecutionError('batch_limit_exceeded');
  const now = input.now ?? new Date();
  const maxBatches = input.maxBatches ?? 1;
  if (!Number.isInteger(maxBatches) || maxBatches < 1 || maxBatches > ACQUISITION_RETENTION_MAX_BATCHES) {
    throw new RetentionExecutionError('batch_limit_exceeded');
  }
  const deadlineAt = input.deadlineAt ?? Number.POSITIVE_INFINITY;
  const report: RetentionRunReport = {
    deletedIds: [],
    blocked: [],
    replayed: [],
    stopped: false,
    batches: 0,
    cursor: input.cursor ?? null,
    wrapped: false,
    stopReason: null,
    scanQueries: 0,
    scanQueryMs: 0,
  };
  const cutoff = now.getTime() - ACQUISITION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let cursorAt: string | null = input.cursor?.startedAt ?? null;
  let cursorId: string | null = input.cursor?.requestId ?? null;
  let wrapped = false;
  let scanQueries = 0;
  let scanRows = 0;
  let scanPages = 0;
  let scanQueryMs = 0;
  let s3Reads = 0;
  let s3Puts = 0;
  const coldLedger = { async getByRequestId() { return null; } };
  const boundedStore: AcqArchiveStore = {
    async putIfAbsent(put) {
      assertWithinExecutionDeadline(deadlineAt);
      s3Puts += 1;
      if (s3Puts > ACQUISITION_S3_MAX_PUTS) throw new RetentionRunStop('s3_budget');
      return withExecutionDeadline(input.store.putIfAbsent(put), deadlineAt);
    },
    async head(key) {
      assertWithinExecutionDeadline(deadlineAt);
      s3Reads += 1;
      if (s3Reads > ACQUISITION_S3_MAX_READS) throw new RetentionRunStop('s3_budget');
      return withExecutionDeadline(input.store.head(key), deadlineAt);
    },
    async get(key, options) {
      assertWithinExecutionDeadline(deadlineAt);
      s3Reads += 1;
      if (s3Reads > ACQUISITION_S3_MAX_READS) throw new RetentionRunStop('s3_budget');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
      try {
        return await withExecutionDeadline(input.store.get(key, { ...options, signal: controller.signal }), deadlineAt);
      } finally {
        clearTimeout(timer);
      }
    },
  };
  const hotLedger = {
    getByRequestId(id: string) {
      return lookupAcquisitionRequest(input.reader, id);
    },
  };
  const publishCursor = () => {
    report.cursor = wrapped || !cursorAt || !cursorId ? null : { startedAt: cursorAt, requestId: cursorId };
    report.wrapped = wrapped;
    report.scanQueries = scanQueries;
    report.scanQueryMs = scanQueryMs;
  };

  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (report.deletedIds.length >= ACQUISITION_SCHEDULED_MAX_DELETES) break;
    const items = [];
    let considered = 0;
    let stopScan = false;
    while (items.length < batchSize && !stopScan) {
    if (!input.onlyIds && Date.now() >= deadlineAt) {
      report.stopReason = 'execution_deadline';
      stopScan = true;
      break;
    }
    if (
      !input.onlyIds &&
      (scanQueries >= ACQUISITION_SCAN_MAX_QUERIES ||
        scanPages >= ACQUISITION_SCAN_MAX_PAGES ||
        scanRows >= ACQUISITION_SCAN_MAX_ROWS ||
        scanQueryMs >= ACQUISITION_SCAN_MAX_MS)
    ) {
      stopScan = true;
      break;
    }
    const queryStarted = Date.now();
    const selected: Awaited<ReturnType<SqlClient['query']>> = input.onlyIds
      ? await input.reader.query(RETENTION_ID_SELECT_SQL, [input.onlyIds])
      : await input.reader.query(ACQUISITION_RETENTION_SCAN_SQL, [cursorAt, cursorId, ACQUISITION_SCAN_PAGE_SIZE]);
    if (!input.onlyIds) scanQueryMs += Date.now() - queryStarted;
    if (!input.onlyIds) {
      scanQueries += 1;
      scanPages += 1;
    }
    if (selected.rows.length === 0) {
      if (!input.onlyIds) wrapped = true;
      stopScan = true;
      break;
    }
    for (const row of selected.rows) {
      if (stopScan) break;
      if (!input.onlyIds && Date.now() >= deadlineAt) {
        report.stopReason = 'execution_deadline';
        stopScan = true;
        break;
      }
      if (!input.onlyIds) {
        scanRows += 1;
        const startedMs = row.request_started_at instanceof Date
          ? row.request_started_at.getTime()
          : Date.parse(String(row.request_started_at));
        if (Number.isFinite(startedMs) && startedMs >= cutoff) {
          wrapped = true;
          cursorAt = null;
          cursorId = null;
          stopScan = true;
          break;
        }
        if (scanRows >= ACQUISITION_SCAN_MAX_ROWS || scanQueryMs >= ACQUISITION_SCAN_MAX_MS) {
          stopScan = true;
        }
      }
      const completeRow = () => {
        if (input.onlyIds) return;
        const startedAt = row.cursor_started_at;
        if (typeof startedAt !== 'string' || startedAt.length === 0) return;
        cursorAt = startedAt;
        cursorId = String(row.request_id);
      };
      const requestId = String(row.request_id);
      if (report.deletedIds.includes(requestId)) {
        completeRow();
        continue;
      }
      considered += 1;
      let record;
      try {
        record = await lookupAcquisitionRequest(input.reader, requestId);
      } catch (err) {
        if (err instanceof RetentionRunStop) {
          report.stopReason = err.stopReason;
          stopScan = true;
          break;
        }
        if (isIncompleteAcquisitionRecord(err)) {
          report.blocked.push({ id: requestId, reason: 'incomplete_metadata' });
          completeRow();
          continue;
        }
        throw err;
      }
      if (!record) {
        report.blocked.push({ id: requestId, reason: 'missing_row' });
        completeRow();
        continue;
      }
      if (suspectedCredential(record)) {
        report.blocked.push({ id: requestId, reason: 'manual_review_suspected_credential' });
        completeRow();
        continue;
      }
      const pinned = row.pinned_by_foreign_key === true;
      const parent = row.referenced_by_parent === true;
      if (pinned || parent || record.archive_status !== 'archived' || record.parse_ok !== true) {
        report.blocked.push({ id: requestId, reason: pinned ? 'foreign_key_reference' : parent ? 'parent_reference' : 'incomplete_metadata' });
        completeRow();
        continue;
      }
      let content;
      try {
        content = await verifyAcquisitionContent(boundedStore, {
        requestId,
        s3Key: record.s3_key,
        envelopeSha256: record.envelope_sha256,
        bodySha256: record.body_sha256,
      });
      } catch (err) {
        if (err instanceof RetentionRunStop) {
          report.stopReason = err.stopReason;
          stopScan = true;
          break;
        }
        throw err;
      }
      if (!content.contentVerified) {
        report.blocked.push({ id: requestId, reason: content.reason });
        completeRow();
        continue;
      }
      let published;
      try {
        published = await publishAcquisitionColdRecord(boundedStore, record);
      } catch (err) {
        if (err instanceof RetentionRunStop) {
          report.stopReason = err.stopReason;
          stopScan = true;
          break;
        }
        throw err;
      }
      if (published.status === 'conflict' || published.status === 'rejected') {
        report.blocked.push({ id: requestId, reason: published.status });
        completeRow();
        continue;
      }
      let evidence;
      let coldOnly;
      try {
        evidence = await verifyColdAcquisition({ store: boundedStore, expected: record, now });
        coldOnly = await resolveAcquisitionReplay({ requestId, ledger: coldLedger, store: boundedStore });
      } catch (err) {
        if (err instanceof RetentionRunStop) {
          report.stopReason = err.stopReason;
          stopScan = true;
          break;
        }
        throw err;
      }
      const candidate: AcquisitionRetentionCandidate = {
        requestId,
        requestStartedAt: record.request_started_at,
        archiveStatus: record.archive_status,
        s3Key: record.s3_key,
        envelopeSha256: record.envelope_sha256,
        bodySha256: record.body_sha256,
        archivedAt: record.archived_at,
        httpStatus: record.http_status,
        parseOk: record.parse_ok,
        pinnedByForeignKey: false,
        referencedByParent: false,
        applicationReferencesClear: true,
        coldEvidence: evidence,
        reconciliationPending: false,
        objectExists: content.objectExists,
        archiveRequestId: content.identityMatches ? requestId : null,
        contentVerified: content.contentVerified,
        envelopeChecksumMatches: content.envelopeChecksumMatches,
        bodyChecksumMatches: content.bodyChecksumMatches,
      };
      const decision = classifyAcquisitionRequest(candidate, { now });
      if (decision.status !== 'ELIGIBLE_VERIFIED' || coldOnly.status !== 'ok' || coldOnly.source !== 'cold') {
        report.blocked.push({ id: requestId, reason: decision.reason });
        completeRow();
        continue;
      }
      const canonical = canonicalizeAcquisitionColdRecord(record);
      if (canonical.sha256 !== evidence.metadataSha256) {
        report.blocked.push({ id: requestId, reason: 'metadata_mismatch' });
        completeRow();
        continue;
      }
      items.push(retentionManifestItem(record, { ledgerSha256: canonical.sha256, coldKey: evidence.metadataKey, coldSha256: evidence.metadataSha256 ?? '' }));
      completeRow();
      if (items.length === batchSize || stopScan) break;
    }
    if (input.onlyIds || selected.rows.length < ACQUISITION_SCAN_PAGE_SIZE) stopScan = true;
    }
    if (items.length === 0) break;
    const manifest = buildRetentionManifest(items, now);
    const deleted = await commitFencedRetentionDeletion(
      input.retention,
      manifest,
      input.leaseToken ?? null,
      input.target === 'production',
    );
    report.batches += 1;
    report.deletedIds.push(...deleted);
    if (input.beforeColdReplay) await input.beforeColdReplay(deleted);
    for (const id of deleted) {
      const still = await lookupAcquisitionRequest(input.reader, id);
      const replay = await resolveAcquisitionReplay({ requestId: id, ledger: hotLedger, store: boundedStore });
      if (still != null || replay.status !== 'ok' || replay.source !== 'cold') {
        report.stopped = true;
        report.stopReason = 'integrity';
        publishCursor();
        return report;
      }
      const item = items.find((entry) => entry.request_id === id);
      if (!item || canonicalizeAcquisitionColdRecord(replay.record).sha256 !== item.ledger_sha256) {
        report.stopped = true;
        report.stopReason = 'integrity';
        publishCursor();
        return report;
      }
      if (replay.envelope.identity.request_id !== id) {
        report.stopped = true;
        report.stopReason = 'integrity';
        publishCursor();
        return report;
      }
      report.replayed.push({
        id,
        ledgerSha256: item.ledger_sha256,
        envelopeSha256: replay.record.envelope_sha256,
        bodySha256: replay.record.body_sha256,
      });
    }
    if (considered === 0) break;
  }
  publishCursor();
  return report;
}
