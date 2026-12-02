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
  ACQUISITION_RETENTION_DEADLINE_MS,
  type RetentionCursor,
  type RetentionCursorStore,
} from '@/lib/acquisition/retention-progress';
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

export function acquisitionRetentionScheduled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ACQUISITION_RETENTION_SCHEDULED === 'authorized';
}

export function acquisitionRetentionMaxBatches(
  target: 'isolated' | 'production',
  requested = 1,
  env: NodeJS.ProcessEnv = process.env
): number {
  const scheduled = target === 'production' && acquisitionRetentionScheduled(env);
  const cap = target === 'production' && !scheduled ? 1 : ACQUISITION_RETENTION_MAX_BATCHES;
  return Math.min(requested, cap);
}

export function acquisitionRetentionTarget(env: NodeJS.ProcessEnv = process.env): 'isolated' | 'production' | 'unset' {
  if (env.ACQUISITION_RETENTION_TARGET === 'production') return 'production';
  if (env.ACQUISITION_RETENTION_TARGET === 'isolated') return 'isolated';
  return 'unset';
}

export type RetentionPlanStop = 'exhausted' | 'window' | 'row_budget' | 'page_budget' | 'query_budget' | 'time_budget' | 'execution_deadline';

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
export async function planAcquisitionRetentionScan(
  reader: SqlClient,
  now = new Date(),
  options?: { cursor?: RetentionCursor | null; deadlineAt?: number }
): Promise<{
  considered: number;
  blocked: number;
  databaseEligible: number;
  reachedDatabaseEligible: boolean;
  blockedReasons: Record<string, number>;
  queries: number;
  stopReason: RetentionPlanStop;
  cursor: RetentionCursor | null;
  wrapped: boolean;
  eligibleIds: string[];
}> {
  const cutoff = now.getTime() - ACQUISITION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let cursorAt: string | null = options?.cursor?.startedAt ?? null;
  let cursorId: string | null = options?.cursor?.requestId ?? null;
  let queries = 0;
  let scanned = 0;
  let blocked = 0;
  let databaseEligible = 0;
  let queryMs = 0;
  let wrapped = false;
  const eligibleIds: string[] = [];
  const blockedReasons: Record<string, number> = {};
  let stopReason: RetentionPlanStop = 'exhausted';
  const finish = (reason: RetentionPlanStop, wrap: boolean) => {
    if (wrap) wrapped = true;
    return {
      considered: scanned,
      blocked,
      databaseEligible,
      reachedDatabaseEligible: databaseEligible > 0,
      blockedReasons,
      queries,
      stopReason: reason,
      cursor: wrapped || !cursorAt || !cursorId ? null : { startedAt: cursorAt, requestId: cursorId },
      wrapped,
      eligibleIds,
    };
  };
  while (scanned < ACQUISITION_SCAN_MAX_ROWS) {
    if (options?.deadlineAt != null && Date.now() >= options.deadlineAt) return finish('execution_deadline', false);
    if (queries >= ACQUISITION_SCAN_MAX_QUERIES || queries >= ACQUISITION_SCAN_MAX_PAGES) {
      return finish(queries >= ACQUISITION_SCAN_MAX_PAGES ? 'page_budget' : 'query_budget', false);
    }
    if (queryMs >= ACQUISITION_SCAN_MAX_MS) return finish('time_budget', false);
    const queryStarted = Date.now();
    const selected = await reader.query(ACQUISITION_RETENTION_SCAN_SQL, [cursorAt, cursorId, ACQUISITION_SCAN_PAGE_SIZE]);
    queryMs += Date.now() - queryStarted;
    queries += 1;
    if (selected.rows.length === 0) return finish('exhausted', true);
    for (const row of selected.rows) {
      const cursor = row.cursor_started_at;
      if (typeof cursor !== 'string' || cursor.length === 0) return finish('exhausted', false);
      const requestId = String(row.request_id);
      const startedAt = row.request_started_at instanceof Date ? row.request_started_at.getTime() : Date.parse(String(row.request_started_at));
      if (Number.isFinite(startedAt) && startedAt >= cutoff) return finish('window', true);
      cursorAt = cursor;
      cursorId = requestId;
      scanned += 1;
      const reason = classifyRetentionScanRow(row, now);
      if (reason === 'database_eligible') {
        databaseEligible += 1;
        eligibleIds.push(requestId);
      } else {
        blocked += 1;
        blockedReasons[reason] = (blockedReasons[reason] ?? 0) + 1;
      }
      if (scanned >= ACQUISITION_SCAN_MAX_ROWS) {
        stopReason = 'row_budget';
        break;
      }
      if (queryMs >= ACQUISITION_SCAN_MAX_MS) return finish('time_budget', false);
    }
    if (stopReason === 'row_budget') return finish('row_budget', false);
    if (selected.rows.length < ACQUISITION_SCAN_PAGE_SIZE) return finish('exhausted', true);
  }
  return finish(stopReason, false);
}

export async function runAcquisitionRetentionEntry(input: {
  env?: NodeJS.ProcessEnv;
  config?: StorageItConfig;
  reader?: SqlClient;
  retention?: SqlClient;
  store?: AcqArchiveStore;
  now?: Date;
  maxBatches?: number;
  cursorStore?: RetentionCursorStore;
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
  stopReason?: RetentionPlanStop | NonNullable<RetentionRunReport['stopReason']>;
  deletedIds?: string[];
  replayed?: RetentionRunReport['replayed'];
  stopped?: boolean;
  blockedItems?: RetentionRunReport['blocked'];
  overlap?: boolean;
  cursor?: RetentionCursor | null;
  wrapped?: boolean;
  scanQueries?: number;
  scanQueryMs?: number;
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
  const now = input.now ?? new Date();
  const lease = input.cursorStore ? await input.cursorStore.claim(now, 'acquisition-retention') : null;
  if (input.cursorStore && !lease) {
    return { status: 'executed', deleted: 0, blocked: 0, batches: 0, overlap: true };
  }
  try {
    const report: RetentionRunReport = await runIsolatedAcquisitionRetention({
      config: input.config,
      reader: input.reader,
      retention: input.retention,
      store: input.store,
      now,
      batchSize: 25,
      maxBatches: acquisitionRetentionMaxBatches(target, input.maxBatches ?? 1, env),
      target,
      env,
      cursor: lease?.cursor ?? null,
      deadlineAt: Date.now() + ACQUISITION_RETENTION_DEADLINE_MS,
      leaseToken: lease?.token ?? null,
    });
    if (lease && input.cursorStore) await input.cursorStore.commit(lease.token, report.wrapped ? null : report.cursor);
    return {
      status: 'executed',
      deleted: report.deletedIds.length,
      blocked: report.blocked.length,
      batches: report.batches,
      deletedIds: report.deletedIds,
      replayed: report.replayed,
      stopped: report.stopped,
      blockedItems: report.blocked,
      overlap: false,
      cursor: report.cursor,
      wrapped: report.wrapped,
      stopReason: report.stopReason ?? undefined,
      scanQueries: report.scanQueries,
      scanQueryMs: report.scanQueryMs,
    };
  } finally {
    if (lease && input.cursorStore) await input.cursorStore.release(lease.token);
  }
}
