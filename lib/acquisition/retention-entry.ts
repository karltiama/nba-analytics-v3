/**
 * Deployable acquisition retention entry.
 * Disabled unless ACQUISITION_RETENTION is plan or an authorized execute.
 * Deletion stays inside the existing restricted executor and its 25-row transaction cap.
 */
import { runIsolatedAcquisitionRetention, type RetentionRunReport } from '@/lib/acquisition/retention-executor';
import type { StorageItConfig } from '@/lib/acquisition/storage-it';
import type { AcqArchiveStore } from '@/lib/acquisition/archive';

type SqlClient = {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[]; rowCount?: number | null }>;
};

export function acquisitionRetentionMode(env: NodeJS.ProcessEnv = process.env): 'disabled' | 'plan' | 'execute' {
  if (env.ACQUISITION_RETENTION === 'plan') return 'plan';
  if (env.ACQUISITION_RETENTION === 'execute' && env.ACQUISITION_RETENTION_EXECUTE === 'authorized') return 'execute';
  return 'disabled';
}

export async function runAcquisitionRetentionEntry(input: {
  env?: NodeJS.ProcessEnv;
  config?: StorageItConfig;
  reader?: SqlClient;
  retention?: SqlClient;
  store?: AcqArchiveStore;
  now?: Date;
  maxBatches?: number;
}): Promise<{ status: 'disabled' | 'planned' | 'executed' | 'unconfigured'; deleted: number; blocked: number; batches: number }> {
  const mode = acquisitionRetentionMode(input.env);
  if (mode === 'disabled') return { status: 'disabled', deleted: 0, blocked: 0, batches: 0 };
  if (!input.config || !input.reader || !input.retention || !input.store) {
    return { status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 };
  }
  if (mode === 'plan') {
    const selected = await input.reader.query(
      `SELECT request_id FROM raw.acquisition_requests ORDER BY request_started_at NULLS LAST LIMIT 25`,
    );
    return { status: 'planned', deleted: 0, blocked: 0, batches: 0, ...{ considered: selected.rows.length } } as {
      status: 'planned';
      deleted: number;
      blocked: number;
      batches: number;
    };
  }
  const report: RetentionRunReport = await runIsolatedAcquisitionRetention({
    config: input.config,
    reader: input.reader,
    retention: input.retention,
    store: input.store,
    now: input.now,
    batchSize: 25,
    maxBatches: Math.min(input.maxBatches ?? 1, 4),
  });
  return { status: 'executed', deleted: report.deletedIds.length, blocked: report.blocked.length, batches: report.batches };
}
