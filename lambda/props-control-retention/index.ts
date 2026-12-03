/**
 * Props control retention runner.
 * Plan is the default. Scheduled execute requires PROPS_CONTROL_RETENTION_SCHEDULED=authorized
 * on the function environment. Manual execute still requires a bound selection sha.
 * The invocation event cannot grant authorization or supply a deletion manifest.
 * Database passwords stay in the connection string and are not written to the result.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import {
  constructPropsControlObjectDeps,
  runPropsControlRetentionEntry,
} from '../../lib/historical/props-control-retention-entry';
import {
  assertNoExternalPropsControlManifest,
  PROPS_CONTROL_RETENTION_BUCKET,
  PROPS_CONTROL_RETENTION_DEADLINE_MS,
  PROPS_CONTROL_RETENTION_HOST,
  PROPS_CONTROL_RETENTION_PROJECT,
  propsControlRetentionScheduled,
  propsControlRunnerMode,
  PropsControlRetentionError,
} from '../../lib/historical/props-control-retention-production';

export function propsControlRetentionLambdaMode(env: NodeJS.ProcessEnv): 'disabled' | 'plan' | 'execute' {
  return propsControlRunnerMode(env);
}

export { assertNoExternalPropsControlManifest, propsControlRetentionScheduled };

export async function handler(event?: unknown, _context?: unknown): Promise<Record<string, unknown>> {
  const env = process.env;
  const started = Date.now();
  try {
    assertNoExternalPropsControlManifest(event);
  } catch (err) {
    const reason = err instanceof PropsControlRetentionError ? err.message : 'external_manifest_rejected';
    console.error(JSON.stringify({
      event: 'props_control_retention_failure',
      mode: 'disabled',
      outcome: 'external_manifest_rejected',
      reason,
      durationMs: Date.now() - started,
    }));
    return {
      status: 'blocked',
      mode: 'disabled',
      eligible: 0,
      expired: 0,
      preserved: 0,
      reason,
      outcome: 'external_manifest_rejected',
      mutations: { database: 0, metadataExpired: 0, archivesModified: 0, historicalPublicationsChanged: 0 },
      durationMs: Date.now() - started,
    };
  }

  const mode = propsControlRetentionLambdaMode(env);
  if (mode === 'disabled') {
    return {
      status: 'disabled',
      mode: 'disabled',
      eligible: 0,
      expired: 0,
      preserved: 0,
      outcome: 'disabled',
      mutations: { database: 0, metadataExpired: 0, archivesModified: 0, historicalPublicationsChanged: 0 },
    };
  }

  const connectionString = (env.PROPS_CONTROL_RETENTION_DATABASE_URL ?? '').trim();
  if (!connectionString.includes(PROPS_CONTROL_RETENTION_HOST) || !connectionString.includes(PROPS_CONTROL_RETENTION_PROJECT)) {
    return {
      status: 'unconfigured',
      mode,
      eligible: 0,
      expired: 0,
      preserved: 0,
      reason: 'database_url_unapproved',
      outcome: 'unconfigured',
      mutations: { database: 0, metadataExpired: 0, archivesModified: 0, historicalPublicationsChanged: 0 },
    };
  }

  const s3 = new S3Client({ region: env.AWS_REGION ?? 'us-east-1' });
  const deps = constructPropsControlObjectDeps(s3, PROPS_CONTROL_RETENTION_BUCKET);
  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 1,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  });
  const client = await pool.connect();
  try {
    const report = await runPropsControlRetentionEntry({
      env,
      connectionString,
      query: async (sql, params) => {
        const result = await client.query(sql, params as never[]);
        return { rows: result.rows };
      },
      historicalStore: deps.historicalStore,
      getPullArchive: deps.getPullArchive,
      coldStore: mode === 'execute' ? deps.createColdStore() : undefined,
      deadlineAt: mode === 'execute' ? started + PROPS_CONTROL_RETENTION_DEADLINE_MS : undefined,
    });
    const payload = {
      event: 'props_control_retention_result',
      ...report,
      scheduled: propsControlRetentionScheduled(env),
      durationMs: Date.now() - started,
    };
    console.log(JSON.stringify({
      event: payload.event,
      status: payload.status,
      mode: payload.mode,
      outcome: payload.outcome ?? null,
      authorization: payload.authorization ?? null,
      scheduled: payload.scheduled,
      eligible: payload.eligible,
      expired: payload.expired,
      preserved: payload.preserved,
      reason: payload.reason ?? null,
      expectedArchiveWorkload: payload.manifest?.expectedArchiveWorkload ?? null,
      expectedDeletionCounts: payload.manifest?.expectedDeletionCounts ?? null,
      deletedGameRuns: payload.deletedGameRuns ?? null,
      deletedOrphanPullRuns: payload.deletedOrphanPullRuns ?? null,
      deletedDailyAttempts: payload.deletedDailyAttempts ?? null,
      exclusionReasons: payload.manifest?.exclusionReasons ?? payload.preservedReasons ?? null,
      mutations: payload.mutations,
      durationMs: payload.durationMs,
    }));
    return payload;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'props_control_retention_failed';
    console.error(JSON.stringify({
      event: 'props_control_retention_failure',
      mode,
      outcome: 'database_failure',
      reason: message,
      durationMs: Date.now() - started,
    }));
    return {
      status: 'blocked',
      mode,
      eligible: 0,
      expired: 0,
      preserved: 0,
      reason: message,
      outcome: 'database_failure',
      mutations: { database: 0, metadataExpired: 0, archivesModified: 0, historicalPublicationsChanged: 0 },
      durationMs: Date.now() - started,
    };
  } finally {
    client.release();
    await pool.end();
  }
}
