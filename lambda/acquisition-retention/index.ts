/**
 * Acquisition retention runner.
 * Plan is the default. Execute runs only when the function environment carries
 * the reviewed production authorization, and one invocation still caps at one batch.
 * The invocation event cannot grant that authorization.
 * The database password stays in the connection and is not written to the result.
 */
import { Pool } from 'pg';
import type { AcqArchiveStore } from '../../lib/acquisition/archive';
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
import { S3AcqArchiveStore } from '../../lib/acquisition/s3-store';
import type { StorageItConfig } from '../../lib/acquisition/storage-it';

export function retentionRunnerMode(env: NodeJS.ProcessEnv): 'disabled' | 'plan' | 'execute' {
  if (
    env.ACQUISITION_RETENTION === 'execute' &&
    env.ACQUISITION_RETENTION_EXECUTE === 'authorized' &&
    env.ACQUISITION_RETENTION_TARGET === 'production'
  ) {
    return 'execute';
  }
  if (env.ACQUISITION_RETENTION_EXECUTE != null) return 'disabled';
  if (env.ACQUISITION_RETENTION !== 'plan') return 'disabled';
  if (env.ACQUISITION_RETENTION_TARGET !== 'production') return 'disabled';
  return 'plan';
}

export type RetentionS3Counts = {
  gets: number;
  heads: number;
  puts: number;
  getBytes: number;
  putBytes: number;
};

export function countingArchiveStore(inner: AcqArchiveStore): AcqArchiveStore & { counts: RetentionS3Counts } {
  const counts: RetentionS3Counts = { gets: 0, heads: 0, puts: 0, getBytes: 0, putBytes: 0 };
  return {
    counts,
    async putIfAbsent(input) {
      counts.puts += 1;
      counts.putBytes += input.body.length;
      return inner.putIfAbsent(input);
    },
    async head(key) {
      counts.heads += 1;
      return inner.head(key);
    },
    async get(key, options) {
      counts.gets += 1;
      const result = await inner.get(key, options);
      if (result) counts.getBytes += result.body.length;
      return result;
    },
  };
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
  const mode = retentionRunnerMode(env);
  if (mode === 'disabled') return { status: 'disabled', deleted: 0, blocked: 0, batches: 0 };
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
  const store = mode === 'execute'
    ? countingArchiveStore(new S3AcqArchiveStore({ bucket: APPROVED_RETENTION_BUCKET, region: 'us-east-1' }))
    : undefined;
  const client = await pool.connect();
  try {
    const report = await runAcquisitionRetentionEntry({
      env,
      config: configFromUrl(url, password),
      reader: client,
      retention: client,
      store,
      now: new Date(),
      maxBatches: 1,
    });
    if (mode === 'plan') return { ...report, deleted: 0 };
    return { ...report, s3: store?.counts };
  } finally {
    client.release();
    await pool.end();
  }
}
