/**
 * Bounded season-2026 starters recovery (M.0B). Restricted writer only.
 *
 * Dry run (default) is plan-only: reads the selection and existing rows through the restricted
 * login, previews storage admission, prints the authorization token. No BDL request, no S3 write,
 * no reservation, no database write.
 *
 *   STARTERS_RECOVERY_DATABASE_URL=<court_context_ingestion login> \
 *     npx tsx scripts/ingestion/backfill-game-starters-2026.ts --manifest <ids.json> --max-games 1 --max-provider-calls 1
 *   STARTERS_RECOVERY_DATABASE_URL=... \
 *     npx tsx scripts/ingestion/backfill-game-starters-2026.ts --et-from 2026-11-05 --et-to 2026-11-07 --max-games 25
 *
 * Execute (separate approval; the token is the one the dry run of the same selection printed):
 *   ... --execute --i-understand-production-write --authorize <token>
 *
 * Env. SUPABASE_DB_URL, DATABASE_URL and the app pool are never read.
 *   STARTERS_RECOVERY_DATABASE_URL  court_context_ingestion login (required)
 *   NBA_DATA_BUCKET                 archive bucket (bound into the token; execute writes there)
 *   NBA_RAW_PREFIX                  optional, default "raw" (bound into the token)
 *   execute only: BALLDONTLIE_API_KEY, STORAGE_RESERVATION_TABLE, BDL_RATE_LIMIT_BACKEND=dynamodb,
 *                 BDL_RATE_LIMIT_TABLE, AWS credentials, DATA_MODE=live_api
 *   optional: --max-runtime-seconds (default 900, max 1800; part of the authorization token)
 */
import 'dotenv/config';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { PoolClient } from 'pg';
import { S3AcqArchiveStore } from '@/lib/acquisition/s3-store';
import { loadPartialIdentityIndex, type SqlQuery } from '@/lib/identity/player-identity-store';
import { createClusterMeasurementPgLeasor } from '@/lib/ops/cluster-measurement-pg';
import { MemoryStorageReservationStore, type StorageReservationStore } from '@/lib/ops/storage-admission';
import { createDynamoStorageReservationStore, STORAGE_RESERVATION_TABLE_NAME } from '@/lib/ops/storage-reservation-dynamo';
import {
  buildStartersRecoveryPlan,
  loadGameIdManifest,
  measureStartersRecoveryCluster,
  parseStartersRecoveryArgv,
  runStartersRecovery,
  STARTERS_RECOVERY_TARGET_ROLE,
  StartersRecoveryPlanError,
  type StartersRecoverySql,
  type StartersRecoverySummary,
} from '@/lib/postgame/starters-recovery';
import { createLambdaPgPool } from '@/lib/runtime/lambda-pg-pool';

const OUT_DIR = path.join('reports', 'trial', 'starters-recovery');
const LOGIN = new RegExp(`^${STARTERS_RECOVERY_TARGET_ROLE}(\\.[A-Za-z0-9]+)?$`);

/** Refuses before connecting: wrong login name, or anything that looks like a privileged URL. */
export function assertRecoveryDatabaseUrl(raw: string | undefined): string {
  const url = (raw ?? '').trim();
  if (!url) throw new StartersRecoveryPlanError('STARTERS_RECOVERY_DATABASE_URL is required (court_context_ingestion login)');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new StartersRecoveryPlanError('STARTERS_RECOVERY_DATABASE_URL is not a URL');
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) throw new StartersRecoveryPlanError('STARTERS_RECOVERY_DATABASE_URL must be postgres://');
  const user = decodeURIComponent(parsed.username);
  if (!LOGIN.test(user)) {
    throw new StartersRecoveryPlanError(`STARTERS_RECOVERY_DATABASE_URL must log in as ${STARTERS_RECOVERY_TARGET_ROLE}; no privileged fallback`);
  }
  return url;
}

function exitCodeFor(summary: StartersRecoverySummary): number {
  const bad = new Set(['fail_partial', 'fail_closed', 'archive_failed', 'admission_denied', 'blocked']);
  if (summary.stopped || summary.outcomes.some((o) => bad.has(o.action))) return 2;
  return 0;
}

async function main(): Promise<void> {
  const args = parseStartersRecoveryArgv(process.argv.slice(2));
  const ids = [...args.gameIds];
  if (args.manifestPath) ids.push(...loadGameIdManifest(readFileSync(args.manifestPath, 'utf8')));
  const plan = buildStartersRecoveryPlan({
    execute: args.execute,
    acknowledged: args.acknowledged,
    authorizeToken: args.authorizeToken,
    gameIds: ids.length > 0 ? ids : null,
    etFrom: args.etFrom,
    etTo: args.etTo,
    maxGames: args.maxGames,
    maxProviderCalls: args.maxProviderCalls,
    maxRuntimeSeconds: args.maxRuntimeSeconds,
    rawPrefix: process.env.NBA_RAW_PREFIX ?? null,
    archiveTarget: process.env.NBA_DATA_BUCKET ?? null,
  });
  const url = assertRecoveryDatabaseUrl(process.env.STARTERS_RECOVERY_DATABASE_URL);

  let reservations: StorageReservationStore = new MemoryStorageReservationStore();
  if (!plan.dryRun) {
    if ((process.env.STORAGE_RESERVATION_TABLE ?? '').trim() !== STORAGE_RESERVATION_TABLE_NAME) {
      throw new StartersRecoveryPlanError(`STORAGE_RESERVATION_TABLE must be ${STORAGE_RESERVATION_TABLE_NAME} for --execute (shared admission ledger)`);
    }
    reservations = createDynamoStorageReservationStore(new DynamoDBClient({}), STORAGE_RESERVATION_TABLE_NAME);
    // The shared limiter coordinates with the Lambdas that also call BDL. A private one would not.
    if ((process.env.BDL_RATE_LIMIT_BACKEND ?? '').trim() !== 'dynamodb' || !(process.env.BDL_RATE_LIMIT_TABLE ?? '').trim()) {
      throw new StartersRecoveryPlanError('execute requires the shared BDL limiter: BDL_RATE_LIMIT_BACKEND=dynamodb and BDL_RATE_LIMIT_TABLE');
    }
  }
  const archiveStore = plan.dryRun ? null : new S3AcqArchiveStore({ bucket: plan.archiveTarget! });
  const apiKey = plan.dryRun ? null : (process.env.BALLDONTLIE_API_KEY ?? process.env.BALDONTLIE_API_KEY ?? '').trim() || null;

  // One writer connection for reads and the write transactions; one separate connection for measurement.
  const writerPool = createLambdaPgPool({ SUPABASE_DB_URL: url, DB_STATEMENT_TIMEOUT_MS: process.env.DB_STATEMENT_TIMEOUT_MS });
  const measurePool = createLambdaPgPool({ SUPABASE_DB_URL: url });
  let client: PoolClient | null = null;
  try {
    client = await writerPool.connect();
    const c = client;
    const sql: StartersRecoverySql = {
      query: async (text, params) => {
        const r = await c.query(text, params);
        return { rows: r.rows, rowCount: r.rowCount };
      },
      writeQuery: async (text, params) => {
        const r = await c.query(text, params);
        return { rows: r.rows, rowCount: r.rowCount };
      },
      beginWrite: async () => void (await c.query('begin')),
      commitWrite: async () => void (await c.query('commit')),
      rollbackWrite: async () => void (await c.query('rollback')),
    };
    const identityQuery: SqlQuery = async (text, params) => c.query(text, params);
    const leasor = createClusterMeasurementPgLeasor(measurePool);
    const summary = await runStartersRecovery(plan, {
      sql,
      archiveStore,
      reservations,
      measure: () => measureStartersRecoveryCluster(leasor, () => new Date()),
      resolveIdentityIndex: (providerIds) => loadPartialIdentityIndex(identityQuery, 'balldontlie', providerIds),
      apiKey,
      now: () => new Date(),
      env: process.env,
    });
    mkdirSync(OUT_DIR, { recursive: true });
    const out = path.join(OUT_DIR, `${summary.dryRun ? 'dry-run' : 'execute'}-${plan.pullRunId}.json`);
    writeFileSync(out, JSON.stringify(summary, null, 2) + '\n');
    console.log(JSON.stringify(summary, null, 2));
    console.error(`\n${summary.dryRun ? 'DRY RUN (no provider, S3 or database writes)' : 'EXECUTE'} games=${summary.candidateGames} toAcquire=${summary.gamesToAcquire} written=${summary.rowsWritten} report=${out}`);
    if (summary.dryRun) console.error(`authorization: ${summary.authorization}`);
    process.exitCode = exitCodeFor(summary);
  } finally {
    client?.release();
    await writerPool.end().catch(() => undefined);
    await measurePool.end().catch(() => undefined);
  }
}

if (process.argv[1] && /backfill-game-starters-2026\.ts$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
    process.exitCode = 1;
  });
}
