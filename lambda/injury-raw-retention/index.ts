/**
 * Injury raw archival + seven-day retention runner.
 * Default deploy posture: plan mode only.
 * Archive export and expire stay fail-closed without explicit authorization + egress budget.
 * Invocation events cannot grant authorization or supply deletion manifests.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { runInjuryRawRetentionEntry } from '../../lib/injuries/retention-entry';
import { createInjuryArchiveObjectStore } from '../../lib/injuries/raw-archive-s3';
import {
  assertInjuryRawDatabaseIdentity,
  assertInjuryRawSession,
  assertNoExternalInjuryRetentionManifest,
  INJURY_RAW_RETENTION_BUCKET,
  INJURY_RAW_RETENTION_LOCK_KEY,
  InjuryRawRetentionError,
  injuryRawRetentionRunnerMode,
} from '../../lib/injuries/retention-production';
import { INJURY_RAW_RETENTION_DEADLINE_MS } from '../../lib/injuries/raw-archive-budget';
import type { InjuryRawRetentionManifest } from '../../lib/injuries/retention-manifest';
import type { ArchiveS3Reader } from '../../lib/prune/archive-gate';

export { INJURY_RAW_RETENTION_DEADLINE_MS };

export function injuryRawRetentionLambdaMode(
  env: NodeJS.ProcessEnv
): 'disabled' | 'plan' | 'execute' {
  return injuryRawRetentionRunnerMode(env);
}

function archiveReaderFromClient(client: S3Client, bucket: string): ArchiveS3Reader {
  return {
    objectExists: async (key) => {
      try {
        const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (err: unknown) {
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404) {
          return false;
        }
        throw err;
      }
    },
    getJson: async <T,>(key: string) => {
      try {
        const { GetObjectCommand } = await import('@aws-sdk/client-s3');
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!out.Body) return null;
        return JSON.parse(await out.Body.transformToString()) as T;
      } catch (err: unknown) {
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404) {
          return null;
        }
        throw err;
      }
    },
  };
}

export async function handler(event?: unknown): Promise<Record<string, unknown>> {
  const env = process.env;
  const started = Date.now();
  try {
    assertNoExternalInjuryRetentionManifest(event);
  } catch (err) {
    const reason = err instanceof InjuryRawRetentionError ? err.message : 'external_manifest_rejected';
    console.error(
      JSON.stringify({
        event: 'injury_raw_retention_failure',
        outcome: 'external_manifest_rejected',
        reason,
        durationMs: Date.now() - started,
      })
    );
    return {
      status: 'blocked',
      mode: 'disabled',
      outcome: 'unauthorized',
      eligible: 0,
      protected: 0,
      expired: 0,
      reason,
      mutations: { database: 0, archivesWritten: 0, archivesVerifiedExisting: 0 },
      durationMs: Date.now() - started,
    };
  }

  const mode = injuryRawRetentionLambdaMode(env);
  if (mode === 'disabled') {
    return {
      status: 'disabled',
      mode: 'disabled',
      outcome: 'disabled',
      eligible: 0,
      protected: 0,
      expired: 0,
      mutations: { database: 0, archivesWritten: 0, archivesVerifiedExisting: 0 },
      durationMs: Date.now() - started,
    };
  }

  const connectionString = (env.INJURY_RAW_RETENTION_DATABASE_URL ?? '').trim();
  try {
    assertInjuryRawDatabaseIdentity(connectionString);
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'database_url_unapproved';
    return {
      status: 'unconfigured',
      mode,
      outcome: 'unauthorized',
      eligible: 0,
      protected: 0,
      expired: 0,
      reason,
      mutations: { database: 0, archivesWritten: 0, archivesVerifiedExisting: 0 },
      durationMs: Date.now() - started,
    };
  }

  const bucket = (env.NBA_DATA_BUCKET ?? INJURY_RAW_RETENTION_BUCKET).trim();
  const rawPrefix = (env.NBA_RAW_PREFIX ?? 'raw').trim().replace(/\/+$/, '') || 'raw';
  const client = new S3Client({ region: env.AWS_REGION ?? 'us-east-1' });
  const pool = new Pool({ connectionString, max: 1, allowExitOnIdle: true });
  let pgClient: import('pg').PoolClient | null = null;

  try {
    pgClient = await pool.connect();
    await assertInjuryRawSession(pgClient);

    const tryLock = async () => {
      const r = await pgClient!.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [INJURY_RAW_RETENTION_LOCK_KEY]
      );
      return Boolean(r.rows[0]?.locked);
    };
    const unlock = async () => {
      await pgClient!.query('SELECT pg_advisory_unlock($1)', [INJURY_RAW_RETENTION_LOCK_KEY]);
    };

    const expireWithManifest = async (manifest: InjuryRawRetentionManifest) => {
      const r = await pgClient!.query<{ deleted: number }>(
        'SELECT (raw.expire_injury_raw_retention($1::jsonb)->>\'deleted\')::int AS deleted',
        [JSON.stringify(manifest)]
      );
      return Number(r.rows[0]?.deleted ?? 0);
    };

    const result = await runInjuryRawRetentionEntry({
      pool: {
        query: (sql, params) => pgClient!.query(sql, params as unknown[] | undefined),
      } as unknown as import('pg').Pool,
      archiveStore: createInjuryArchiveObjectStore({ client, bucket }),
      archiveReader: archiveReaderFromClient(client, bucket),
      rawPrefix,
      env,
      tryLock,
      unlock,
      expireWithManifest: mode === 'execute' ? expireWithManifest : undefined,
    });

    console.log(
      JSON.stringify({
        event: 'injury_raw_retention_result',
        ...result,
      })
    );
    return result;
  } finally {
    if (pgClient) {
      try {
        await pgClient.query('SELECT pg_advisory_unlock_all()');
      } catch {
        // best-effort unlock before release
      }
      pgClient.release();
    }
    await pool.end();
  }
}
