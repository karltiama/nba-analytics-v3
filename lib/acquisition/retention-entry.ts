/**
 * Deployable acquisition retention entry.
 * Disabled unless the mode and target are explicit.
 * Plan reads the ledger and does not publish or delete.
 * Production execute uses the restricted executor only after the approved-target checks.
 */
import type { AcqArchiveStore } from '@/lib/acquisition/archive';
import { ACQUISITION_RETENTION_MAX_BATCHES, ACQUISITION_RETENTION_SCAN_SQL } from '@/lib/acquisition/retention-dry-run';
import { runIsolatedAcquisitionRetention, type RetentionRunReport } from '@/lib/acquisition/retention-executor';
import { assertProductionRetentionExecute, assertProductionRetentionPlan } from '@/lib/acquisition/retention-production';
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
}> {
  const env = input.env ?? process.env;
  const mode = acquisitionRetentionMode(env);
  const target = acquisitionRetentionTarget(env);
  if (mode === 'disabled' || target === 'unset') return { status: 'disabled', deleted: 0, blocked: 0, batches: 0 };
  if (!input.config || !input.reader || !input.retention) {
    return { status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 };
  }
  if (mode === 'plan') {
    if (target === 'production') assertProductionRetentionPlan(input.config, env);
    else {
      assertStorageItConfig(input.config);
      if (env.COURT_CONTEXT_STORAGE_IT !== '1') return { status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 };
    }
    const selected = await input.reader.query(ACQUISITION_RETENTION_SCAN_SQL, [null, null, 25]);
    return { status: 'planned', deleted: 0, blocked: 0, batches: 0, considered: selected.rows.length };
  }
  if (!input.store) return { status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 };
  if (target === 'production') assertProductionRetentionExecute(input.config, env);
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
  return { status: 'executed', deleted: report.deletedIds.length, blocked: report.blocked.length, batches: report.batches };
}
