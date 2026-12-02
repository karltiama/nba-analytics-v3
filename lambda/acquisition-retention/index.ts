/**
 * Plan-only acquisition retention runner.
 * Execute mode is ignored. The handler does not publish objects or delete rows.
 * The database password stays in the connection and is not written to the result.
 */
import { Pool } from 'pg';
import { runAcquisitionRetentionEntry } from '../../lib/acquisition/retention-entry';
import {
  APPROVED_RETENTION_BUCKET,
  APPROVED_RETENTION_HOST,
  APPROVED_RETENTION_PORT,
  APPROVED_RETENTION_PROJECT,
  APPROVED_RETENTION_ROLE,
  APPROVED_RETENTION_S3_ENDPOINT,
  APPROVED_RETENTION_USER,
} from '../../lib/acquisition/retention-production';
import type { StorageItConfig } from '../../lib/acquisition/storage-it';

export function retentionRunnerMode(env: NodeJS.ProcessEnv): 'disabled' | 'plan' {
  if (env.ACQUISITION_RETENTION_EXECUTE != null) return 'disabled';
  if (env.ACQUISITION_RETENTION !== 'plan') return 'disabled';
  if (env.ACQUISITION_RETENTION_TARGET !== 'production') return 'disabled';
  return 'plan';
}

function configFromUrl(url: URL, password: string): StorageItConfig {
  return {
    pgHost: url.hostname,
    pgPort: Number(url.port || APPROVED_RETENTION_PORT),
    pgDatabase: url.pathname.replace(/^\//, ''),
    pgUser: decodeURIComponent(url.username),
    pgPassword: 'not-used-owner-password',
    pgIngestUser: 'court_context_ingest',
    pgIngestPassword: 'not-used-ingest-password',
    pgRetentionUser: APPROVED_RETENTION_ROLE,
    pgRetentionPassword: password,
    s3Endpoint: APPROVED_RETENTION_S3_ENDPOINT,
    s3Bucket: APPROVED_RETENTION_BUCKET,
    s3AccessKeyId: 'iam-role',
    s3SecretAccessKey: 'iam-role',
    psqlBin: '/usr/bin/psql',
  };
}

export async function handler(_event?: unknown, _context?: unknown): Promise<Record<string, unknown>> {
  // Lambda passes the invocation event as the first argument. The schedule
  // payload is empty. Authorization comes only from the function environment.
  const env = process.env;
  if (retentionRunnerMode(env) !== 'plan') return { status: 'disabled', deleted: 0, blocked: 0, batches: 0 };
  const connectionString = (env.ACQUISITION_RETENTION_DATABASE_URL ?? '').trim();
  if (!connectionString.includes(APPROVED_RETENTION_HOST) || !connectionString.includes(APPROVED_RETENTION_PROJECT)) {
    return { status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 };
  }
  const url = new URL(connectionString);
  const password = decodeURIComponent(url.password);
  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 1,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  });
  try {
    const report = await runAcquisitionRetentionEntry({
      env,
      config: configFromUrl(url, password),
      reader: pool,
      retention: pool,
      now: new Date(),
      maxBatches: 1,
    });
    return { ...report, deleted: 0 };
  } finally {
    await pool.end();
  }
}
