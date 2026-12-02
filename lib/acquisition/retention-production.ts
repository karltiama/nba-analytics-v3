/**
 * Production retention authorization.
 * The isolated loopback guard stays in the executor. This module does not relax it.
 * A production call fails closed unless the target, host, bucket, identity, and
 * execute flag all match. Plan mode never receives an archive store.
 */
import type { StorageItConfig } from '@/lib/acquisition/storage-it';

export class RetentionExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetentionExecutionError';
  }
}

export const APPROVED_RETENTION_PROJECT = 'mbubzxjglvhaxikdghqb';
export const APPROVED_RETENTION_HOST = 'aws-1-us-east-2.pooler.supabase.com';
export const APPROVED_RETENTION_PORT = 6543;
export const APPROVED_RETENTION_DATABASE = 'postgres';
export const APPROVED_RETENTION_USER = 'court_context_retention.mbubzxjglvhaxikdghqb';
export const APPROVED_RETENTION_ROLE = 'court_context_retention';
export const APPROVED_RETENTION_BUCKET = 'nba-analytics-data-260029269390';
export const APPROVED_RETENTION_S3_ENDPOINT = 'https://s3.us-east-1.amazonaws.com';

export function assertProductionRetentionTarget(config: StorageItConfig): void {
  if (config.pgHost !== APPROVED_RETENTION_HOST) throw new RetentionExecutionError('production host is not approved');
  if (config.pgPort !== APPROVED_RETENTION_PORT) throw new RetentionExecutionError('production port is not approved');
  if (config.pgDatabase !== APPROVED_RETENTION_DATABASE) throw new RetentionExecutionError('production database is not approved');
  if (config.pgUser !== APPROVED_RETENTION_USER) throw new RetentionExecutionError('production login is not the retention identity');
  if (!config.pgUser.endsWith(`.${APPROVED_RETENTION_PROJECT}`)) {
    throw new RetentionExecutionError('production project is not approved');
  }
  if (config.pgRetentionUser !== APPROVED_RETENTION_ROLE) {
    throw new RetentionExecutionError('production role is not the dedicated executor');
  }
  if (config.pgRetentionPassword === config.pgPassword || config.pgRetentionPassword === config.pgIngestPassword) {
    throw new RetentionExecutionError('retention credential must be distinct');
  }
  if (config.s3Bucket !== APPROVED_RETENTION_BUCKET) throw new RetentionExecutionError('production bucket is not approved');
  if (config.s3Endpoint !== APPROVED_RETENTION_S3_ENDPOINT) throw new RetentionExecutionError('production object endpoint is not approved');
}

export function assertProductionRetentionPlan(config: StorageItConfig, env: NodeJS.ProcessEnv): void {
  if (env.ACQUISITION_RETENTION_TARGET !== 'production') throw new RetentionExecutionError('production target is not set');
  if (env.ACQUISITION_RETENTION !== 'plan') throw new RetentionExecutionError('production plan is not set');
  if (env.ACQUISITION_RETENTION_EXECUTE != null) throw new RetentionExecutionError('production plan cannot carry execute authorization');
  assertProductionRetentionTarget(config);
}

export function assertProductionRetentionExecute(config: StorageItConfig, env: NodeJS.ProcessEnv): void {
  if (env.ACQUISITION_RETENTION_TARGET !== 'production') throw new RetentionExecutionError('production target is not set');
  if (env.ACQUISITION_RETENTION !== 'execute') throw new RetentionExecutionError('production execute is not set');
  if (env.ACQUISITION_RETENTION_EXECUTE !== 'authorized') throw new RetentionExecutionError('production execute is not authorized');
  assertProductionRetentionTarget(config);
}

export async function assertProductionRetentionSession(reader: {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
}): Promise<void> {
  const result = await reader.query('SELECT current_user AS current_user');
  if (result.rows[0]?.current_user !== APPROVED_RETENTION_ROLE) {
    throw new RetentionExecutionError('production session is not the retention identity');
  }
}
