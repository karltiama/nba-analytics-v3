/**
 * Deployable acquisition retention entry.
 * Disabled unless the mode and target are explicit.
 * Plan reads the ledger and does not publish or delete.
 * Production execute uses the restricted executor only after the approved-target checks.
 */
import type { AcqArchiveStore } from '@/lib/acquisition/archive';
import {
  ACQUISITION_RETENTION_DAYS,
  ACQUISITION_RETENTION_MAX_BATCHES,
  ACQUISITION_RETENTION_SCAN_SQL,
  ACQUISITION_SCAN_MAX_MS,
  ACQUISITION_SCAN_MAX_PAGES,
  ACQUISITION_SCAN_MAX_QUERIES,
  ACQUISITION_SCAN_MAX_ROWS,
  ACQUISITION_SCAN_PAGE_SIZE,
} from '@/lib/acquisition/retention-dry-run';
import { runIsolatedAcquisitionRetention, type RetentionRunReport } from '@/lib/acquisition/retention-executor';
import {
  assertProductionRetentionExecute,
  assertProductionRetentionPlan,
  assertProductionRetentionSession,
} from '@/lib/acquisition/retention-production';
import { assertStorageItConfig, type StorageItConfig } from '@/lib/acquisition/storage-it';

type SqlClient = {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[]; rowCount?: number | null }>;
};

export function acquisitionRetentionMode(env: NodeJS.ProcessEnv = process.env): 'disabled' | 'plan' | 'execute' {
  if (env.ACQUISITION_RETENTION === 'plan') {
    if (env.ACQUISITION_RETENTION_EXECUTE != null) return 'disabled';
    return 'plan';
  }
  if (env.ACQUISITION_RETENTION === 'execute' && env.ACQUISITION_RETENTION_EXECUTE === 'authorized') return 'execute';
  return 'disabled';
}

export function acquisitionRetentionMaxBatches(target: 'isolated' | 'production', requested = 1): number {
  return Math.min(requested, target === 'production' ? 1 : ACQUISITION_RETENTION_MAX_BATCHES);
}

export function acquisitionRetentionTarget(env: NodeJS.ProcessEnv = process.env): 'isolated' | 'production' | 'unset' {
  if (env.ACQUISITION_RETENTION_TARGET === 'production') return 'production';
  if (env.ACQUISITION_RETENTION_TARGET === 'isolated') return 'isolated';
  return 'unset';
}

export type RetentionPlanStop = 'exhausted' | 'window' | 'row_budget' | 'page_budget' | 'query_budget' | 'time_budget';

export function classifyRetentionScanRow(row: Record<string, unknown>, now: Date): string {
  const started = row.request_started_at instanceof Date ? row.request_started_at : new Date(String(row.request_started_at ?? ''));
  const cutoff = now.getTime() - ACQUISITION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  if (!Number.isFinite(started.getTime()) || started.getTime() >= cutoff) return 'retention_window';
  if (row.pinned_by_foreign_key === true) return 'foreign_key_reference';
  if (row.referenced_by_parent === true) return 'parent_reference';
  if (row.archive_status !== 'archived' || row.parse_ok !== true) return 'incomplete_metadata';
  return 'database_eligible';
}

/** Read-only scan. It does not publish an object and does not delete a row. */
export async function planAcquisitionRetentionScan(reader: SqlClient, now = new Date()): Promise<{
  considered: number;
  blocked: number;
  databaseEligible: number;
  reachedDatabaseEligible: boolean;
  blockedReasons: Record<string, number>;
  queries: number;
  stopReason: RetentionPlanStop;
}> {
  const cutoff = now.getTime() - ACQUISITION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let cursorAt: string | null = null;
  let cursorId: string | null = null;
  let queries = 0;
  let scanned = 0;
  let blocked = 0;
  let databaseEligible = 0;
  const blockedReasons: Record<string, number> = {};
  const started = Date.now();
  let stopReason: RetentionPlanStop = 'exhausted';
  while (scanned < ACQUISITION_SCAN_MAX_ROWS) {
    if (queries >= ACQUISITION_SCAN_MAX_QUERIES || queries >= ACQUISITION_SCAN_MAX_PAGES) {
      stopReason = queries >= ACQUISITION_SCAN_MAX_PAGES ? 'page_budget' : 'query_budget';
      break;
    }
    if (Date.now() - started >= ACQUISITION_SCAN_MAX_MS) {
      stopReason = 'time_budget';
      break;
    }
    const selected = await reader.query(ACQUISITION_RETENTION_SCAN_SQL, [cursorAt, cursorId, ACQUISITION_SCAN_PAGE_SIZE]);
    queries += 1;
    if (selected.rows.length === 0) break;
    for (const row of selected.rows) {
      const cursor = row.cursor_started_at;
      if (typeof cursor !== 'string' || cursor.length === 0) {
        stopReason = 'exhausted';
        return { considered: scanned, blocked, databaseEligible, reachedDatabaseEligible: databaseEligible > 0, blockedReasons, queries, stopReason };
      }
      cursorAt = cursor;
      cursorId = String(row.request_id);
      const startedAt = row.request_started_at instanceof Date ? row.request_started_at.getTime() : Date.parse(String(row.request_started_at));
      if (Number.isFinite(startedAt) && startedAt >= cutoff) {
        stopReason = 'window';
        return { considered: scanned, blocked, databaseEligible, reachedDatabaseEligible: databaseEligible > 0, blockedReasons, queries, stopReason };
      }
      scanned += 1;
      const reason = classifyRetentionScanRow(row, now);
      if (reason === 'database_eligible') databaseEligible += 1;
      else {
        blocked += 1;
        blockedReasons[reason] = (blockedReasons[reason] ?? 0) + 1;
      }
      if (scanned >= ACQUISITION_SCAN_MAX_ROWS) {
        stopReason = 'row_budget';
        break;
      }
    }
    if (selected.rows.length < ACQUISITION_SCAN_PAGE_SIZE) break;
  }
  return {
    considered: scanned,
    blocked,
    databaseEligible,
    reachedDatabaseEligible: databaseEligible > 0,
    blockedReasons,
    queries,
    stopReason,
  };
}

export async function runAcquisitionRetentionEntry(input: {
  env?: NodeJS.ProcessEnv;
  config?: StorageItConfig;
  reader?: SqlClient;
  retention?: SqlClient;
  store?: AcqArchiveStore;
  now?: Date;
  maxBatches?: number;
}): Promise<{
  status: 'disabled' | 'planned' | 'executed' | 'unconfigured';
  deleted: number;
  blocked: number;
  batches: number;
  considered?: number;
  databaseEligible?: number;
  reachedDatabaseEligible?: boolean;
  blockedReasons?: Record<string, number>;
  queries?: number;
  stopReason?: RetentionPlanStop;
  deletedIds?: string[];
  replayed?: RetentionRunReport['replayed'];
  stopped?: boolean;
  blockedItems?: RetentionRunReport['blocked'];
}> {
  const env = input.env ?? process.env;
  const mode = acquisitionRetentionMode(env);
  const target = acquisitionRetentionTarget(env);
  if (mode === 'disabled' || target === 'unset') return { status: 'disabled', deleted: 0, blocked: 0, batches: 0 };
  if (!input.config || !input.reader || !input.retention) {
    return { status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 };
  }
  if (mode === 'plan') {
    if (target === 'production') {
      assertProductionRetentionPlan(input.config, env);
      await assertProductionRetentionSession(input.reader);
    } else {
      assertStorageItConfig(input.config);
      if (env.COURT_CONTEXT_STORAGE_IT !== '1') return { status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 };
    }
    const planned = await planAcquisitionRetentionScan(input.reader, input.now);
    return { status: 'planned', deleted: 0, batches: 0, ...planned };
  }
  if (!input.store) return { status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 };
  if (target === 'production') {
    assertProductionRetentionExecute(input.config, env);
    await assertProductionRetentionSession(input.reader);
  }
  const report: RetentionRunReport = await runIsolatedAcquisitionRetention({
    config: input.config,
    reader: input.reader,
    retention: input.retention,
    store: input.store,
    now: input.now,
    batchSize: 25,
    maxBatches: acquisitionRetentionMaxBatches(target, input.maxBatches ?? 1),
    target,
    env,
  });
  return {
    status: 'executed',
    deleted: report.deletedIds.length,
    blocked: report.blocked.length,
    batches: report.batches,
    deletedIds: report.deletedIds,
    replayed: report.replayed,
    stopped: report.stopped,
    blockedItems: report.blocked,
  };
}
