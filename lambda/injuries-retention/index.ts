/**
 * Daily injury backup and cleanup. See lib/injuries/daily-retention.ts.
 *
 * INJURY_RETENTION_MODE: plan (default, reads only), archive (backup only), execute (backup, then delete).
 * execute also needs PRUNE_ENABLED=1, DATA_MODE=live_api, OFFSEASON_MODE=0 and CRON_DRY_RUN=0; without
 * them it backs up and deletes nothing. The invocation event is ignored.
 * Throws on any failed day so the Lambda Errors alarm fires.
 */
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import {
  runInjuryRetention,
  type InjuryArchiveStore,
  type InjuryRetentionMode,
  type InjuryRetentionReport,
} from '../../lib/injuries/daily-retention';
import { CLUSTER_DATABASE_TOTAL_SQL } from '../../lib/ops/cluster-measurement';
import { evaluateDestructivePruneGate } from '../../lib/prune/env-gate';

export const INJURY_RETENTION_LOGIN = 'court_context_injury_retention';

export function resolveInjuryRetentionMode(
  env: Record<string, string | undefined>
): { mode: InjuryRetentionMode; reason: string | null } {
  const requested = (env.INJURY_RETENTION_MODE ?? '').trim();
  if (requested === 'archive') return { mode: 'archive', reason: null };
  if (requested !== 'execute') return { mode: 'plan', reason: null };
  const gate = evaluateDestructivePruneGate(env);
  return gate.allowed ? { mode: 'execute', reason: null } : { mode: 'archive', reason: gate.reason };
}

function isMissing(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
}

export function createInjuryArchiveStore(s3: Pick<S3Client, 'send'>, bucket: string): InjuryArchiveStore {
  const send = s3.send.bind(s3) as S3Client['send'];
  return {
    async getText(key) {
      try {
        const out = await send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!out.Body) throw new Error(`empty S3 body for ${key}`);
        return await out.Body.transformToString();
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },
    async createText(key, body) {
      await send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: 'application/x-ndjson',
        IfNoneMatch: '*',
      }));
    },
    async putManifest(key, body) {
      await send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'application/json' }));
    },
  };
}

export async function handler(): Promise<InjuryRetentionReport> {
  const env = process.env;
  const started = Date.now();
  const { mode, reason } = resolveInjuryRetentionMode(env);
  const connectionString = (env.INJURY_RETENTION_DATABASE_URL ?? '').trim();
  const bucket = (env.NBA_DATA_BUCKET ?? '').trim();
  if (!bucket) throw new Error('NBA_DATA_BUCKET is required');
  if (!connectionString.includes(INJURY_RETENTION_LOGIN)) {
    throw new Error(`INJURY_RETENTION_DATABASE_URL must use the ${INJURY_RETENTION_LOGIN} login`);
  }

  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 1,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
  });
  try {
    const report = await runInjuryRetention({
      query: async (sql, params) => ({ rows: (await pool.query(sql, params as never[])).rows }),
      store: createInjuryArchiveStore(new S3Client({ region: env.AWS_REGION ?? 'us-east-1' }), bucket),
      mode,
      rawPrefix: env.NBA_RAW_PREFIX,
    });
    // Read after the deletes. A failure here raises, so a missing reading is not silent.
    const size = await pool.query(CLUSTER_DATABASE_TOTAL_SQL);
    console.log(JSON.stringify({
      event: 'injury_retention_result',
      mode: report.mode,
      deletesBlocked: reason,
      ok: report.ok,
      archivedRows: report.archivedRows,
      deletedRows: report.deletedRows,
      deferredDays: report.deferredDays,
      // A JSON number: the storage alarm compares it with >=.
      clusterBytes: Number(size.rows[0]?.cluster_bytes),
      days: report.days.length,
      failures: report.days.filter((day) => day.reason != null).map((day) => ({ day: day.day, reason: day.reason })),
      durationMs: Date.now() - started,
    }));
    if (!report.ok) throw new Error('injury retention finished with failed days');
    return report;
  } finally {
    await pool.end();
  }
}
