/**
 * Acquisition retention runner.
 * Plan is the default. A one-batch canary runs only when the function
 * environment carries execute authorization. Four batches require a separate
 * scheduled authorization that this deployment does not set. The invocation
 * event cannot grant either authorization.
 * The database password stays in the connection and is not written to the result.
 */
import { Pool } from 'pg';
import type { AcqArchiveStore } from '../../lib/acquisition/archive';
import { runAcquisitionRetentionEntry, acquisitionRetentionScheduled } from '../../lib/acquisition/retention-entry';
import { verifyAcquisitionContent } from '../../lib/acquisition/retention-dry-run';
import { pgRetentionCursorStore } from '../../lib/acquisition/retention-progress';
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

function verificationIds(event: unknown): string[] | null {
  if (event == null || typeof event !== 'object') return null;
  const body = event as { action?: unknown; requestIds?: unknown };
  if (body.action !== 'verify-archives' || !Array.isArray(body.requestIds)) return null;
  if (body.requestIds.length < 1 || body.requestIds.length > 4) return null;
  const ids = body.requestIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 80);
  return ids.length === body.requestIds.length ? ids : null;
}

export async function handler(event?: unknown, _context?: unknown): Promise<Record<string, unknown>> {
  // Lambda passes the invocation event as the first argument. The schedule
  // payload is empty. Authorization comes only from the function environment.
  const env = process.env;
  const mode = retentionRunnerMode(env);
  const verifyIds = verificationIds(event);
  if (verifyIds && mode !== 'plan') return { status: 'disabled', deleted: 0, blocked: 0, batches: 0 };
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
    if (verifyIds) {
      const selected = await client.query(
        `SELECT request_id, s3_key, envelope_sha256, body_sha256
         FROM raw.acquisition_requests
         WHERE request_id = ANY($1::text[])`,
        [verifyIds]
      );
      const found = new Map(selected.rows.map((row) => [String(row.request_id), row]));
      const archive = countingArchiveStore(new S3AcqArchiveStore({ bucket: APPROVED_RETENTION_BUCKET, region: 'us-east-1' }));
      const results = [];
      for (const id of verifyIds) {
        const row = found.get(id);
        if (!row || typeof row.s3_key !== 'string' || typeof row.envelope_sha256 !== 'string') {
          results.push({ requestId: id, reason: 'missing_row' });
          continue;
        }
        const verified = await verifyAcquisitionContent(archive, {
          requestId: id,
          s3Key: row.s3_key,
          envelopeSha256: row.envelope_sha256,
          bodySha256: typeof row.body_sha256 === 'string' ? row.body_sha256 : null,
        });
        results.push({
          requestId: id,
          reason: verified.reason,
          objectExists: verified.objectExists,
          envelopeChecksumMatches: verified.envelopeChecksumMatches,
          bodyChecksumMatches: verified.bodyChecksumMatches,
        });
      }
      return { status: 'verified', deleted: 0, blocked: 0, batches: 0, results, s3: archive.counts };
    }
    const report = await runAcquisitionRetentionEntry({
      env,
      config: configFromUrl(url, password),
      reader: client,
      retention: client,
      store,
      now: new Date(),
      maxBatches: mode === 'execute' && acquisitionRetentionScheduled(env) ? 4 : 1,
      cursorStore: mode === 'execute' ? pgRetentionCursorStore(client) : undefined,
    });
    if (mode === 'plan') return { ...report, deleted: 0 };
    return { ...report, s3: store?.counts };
  } finally {
    client.release();
    await pool.end();
  }
}
