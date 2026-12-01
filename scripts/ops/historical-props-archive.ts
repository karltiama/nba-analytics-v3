/**
 * One historical game. Isolated target only.
 *
 *   npx tsx scripts/ops/historical-props-archive.ts --target isolated --game 940001 --plan
 *   npx tsx scripts/ops/historical-props-archive.ts --target isolated --game 940001 --execute
 *   npx tsx scripts/ops/historical-props-archive.ts --target isolated --game 940001 --verify
 *
 * `--target production` is refused. This process does not read production credentials.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import pg from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
import { createStorageItPgClient, createStorageItS3Client, loadStorageItEnv } from '../../lib/acquisition/storage-it';
import { runArchiveOperation, parseArchiveArgs } from '../../lib/historical/props-archive-operator';
import { s3PropsObjectStore } from '../../lib/historical/props-observation-archive';
import { sha256Buffer } from '../../lib/historical/props-observation';
import type { DatabaseAttempt, CoverageLedger } from '../../lib/historical/props-coverage';
import { evaluateOperatorCoverage } from '../../lib/historical/props-coverage';
import {
  CANARY_BUCKET,
  CANARY_GAME_ID,
  CANARY_MAX_COMPRESSED_BYTES,
  CANARY_MAX_LOGICAL_BYTES,
  CANARY_MAX_POINTER_BYTES,
  type CanaryAuthorization,
  type CanaryS3Log,
  assertArchivalTarget,
  assertCanaryCoverage,
  assertCanarySource,
  chargeDbTransfer,
  s3CanaryObjectStore,
} from '../../lib/historical/props-canary-authorization';
import { readConsistentSource, readRestoration, restoreArtifact, restorationObjectKey, restorationPointerKey } from '../../lib/historical/props-source-archive';
import { encodeRestoration, restorationChecksum, rowsEqual, type RestorationCell } from '../../lib/historical/props-source-restoration';

async function loadAttempts(client: import('pg').ClientBase, gameId: string): Promise<DatabaseAttempt[]> {
  const present = await client.query<{ name: string | null }>(`SELECT to_regclass('raw.player_prop_game_runs')::text AS name`);
  if (!present.rows[0]?.name) return [];
  const runs = await client.query<{ pull_run_id: string; status: string; archive_status: string }>(
    `SELECT pull_run_id::text, status, archive_status
       FROM raw.player_prop_game_runs
      WHERE game_id = $1
      ORDER BY pull_run_id`,
    [gameId]
  );
  return runs.rows.map((run) => {
    let coverage: DatabaseAttempt['coverage'] = 'pending';
    if (run.archive_status === 'archived') coverage = 'archived';
    else if (run.status === 'error' || run.status === 'failed' || run.archive_status === 'failed') coverage = 'failed';
    return { pullRunId: run.pull_run_id, coverage };
  });
}

const budgetDirectory = process.env.COURT_CONTEXT_CANARY_BUDGET_DIR ?? '/tmp/m10c2';

function headCommit(): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8' }).trim();
}

function loadReaderUrl(): string {
  const file = process.env.COURT_CONTEXT_PRODUCTION_ENV ?? path.resolve(__dirname, '../../../nba-analytics-v3/.env');
  const text = readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    if (!line.startsWith('SUPABASE_DB_URL=')) continue;
    const value = line.slice('SUPABASE_DB_URL='.length).trim().replace(/^['"]|['"]$/g, '');
    if (!value.startsWith('postgres')) throw new Error('production reader is not configured');
    return value;
  }
  throw new Error('production reader is not configured');
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function productionClient(): pg.Client {
  return new pg.Client({
    connectionString: loadReaderUrl(),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 8000,
    query_timeout: 8000,
    application_name: 'court-context-m10c2-canary',
    options: '-c default_transaction_read_only=on',
  });
}

function canaryCredentials(file: string): { accessKeyId: string; secretAccessKey: string; sessionToken: string } {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string } };
  const accessKeyId = parsed.Credentials?.AccessKeyId;
  const secretAccessKey = parsed.Credentials?.SecretAccessKey;
  const sessionToken = parsed.Credentials?.SessionToken;
  if (!accessKeyId || !secretAccessKey || !sessionToken) throw new Error('canary credentials are not a temporary session');
  const identity = execFileSync('aws', ['sts', 'get-caller-identity', '--output', 'json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AWS_ACCESS_KEY_ID: accessKeyId,
      AWS_SECRET_ACCESS_KEY: secretAccessKey,
      AWS_SESSION_TOKEN: sessionToken,
      AWS_DEFAULT_REGION: 'us-east-1',
    },
  });
  const arn = (JSON.parse(identity) as { Arn?: string }).Arn ?? '';
  if (!arn.startsWith('arn:aws:sts::260029269390:assumed-role/court-context-props-archive-canary/')) {
    throw new Error('canary writes require the restricted role');
  }
  return { accessKeyId, secretAccessKey, sessionToken };
}

async function runCanary(command: ReturnType<typeof parseArchiveArgs>): Promise<void> {
  mkdirSync(budgetDirectory, { recursive: true });
  const transferFile = path.join(budgetDirectory, 'db-transfer.json');
  const s3File = path.join(budgetDirectory, 's3-log.json');
  const transfer = readJson<{ used: number }>(transferFile, { used: 0 });
  const s3Log = readJson<CanaryS3Log>(s3File, { used: 0, calls: [] });
  const client = productionClient();
  let isolated: pg.Client | null = null;
  try {
    await client.connect();
    const attempts = await loadAttempts(client, CANARY_GAME_ID);
    const coverageIds = attempts.map((attempt) => attempt.pullRunId);
    const planned = attempts.filter((attempt) => attempt.coverage !== 'post_tip').map((attempt) => attempt.pullRunId);
    const artifact = await readConsistentSource(client, { gameId: CANARY_GAME_ID });
    const encoded = encodeRestoration(artifact);
    chargeDbTransfer(transfer, encoded.logicalBytes);
    if (encoded.logicalBytes > CANARY_MAX_LOGICAL_BYTES || encoded.body.length > CANARY_MAX_COMPRESSED_BYTES) {
      throw new Error('canary artifact exceeds the reviewed size limit');
    }
    const checksum = restorationChecksum(artifact);
    const counts = {
      snapshotCount: artifact.snapshots.rowCount,
      closingCount: artifact.closing.rowCount,
      firstSeenCount: artifact.firstSeen.rowCount,
    };
    if (counts.snapshotCount !== 6067 || counts.closingCount !== 862 || counts.firstSeenCount !== 862) {
      throw new Error('source counts differ from the reviewed game');
    }
    const ledger: CoverageLedger = evaluateOperatorCoverage({ databaseAttempts: attempts, claimedPlan: planned, claimedPullIds: coverageIds });
    assertCanaryCoverage(ledger);
    const summary: Record<string, unknown> = {
      mode: command.mode,
      gameId: CANARY_GAME_ID,
      target: 'canary',
      writes: false,
      ...counts,
      snapshotChecksum: artifact.snapshots.checksum,
      closingChecksum: artifact.closing.checksum,
      firstSeenChecksum: artifact.firstSeen.checksum,
      checksum,
      logicalBytes: encoded.logicalBytes,
      compressedBytes: encoded.body.length,
      coverageComplete: false,
      provenance: 'relational_copy',
      sourceCoverage: 'unavailable',
      coverage: ledger,
      dbTransferBytes: transfer.used,
      s3Attempts: s3Log.used,
    };
    if (command.mode === 'plan') {
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      return;
    }
    const authorization = JSON.parse(readFileSync(command.authorizationPath ?? '', 'utf8')) as CanaryAuthorization;
    assertCanarySource(authorization, { ...counts, checksum }, new Date().toISOString(), headCommit());
    const credentials = canaryCredentials(command.credentialsPath ?? '');
    const store = s3CanaryObjectStore(new S3Client({ region: 'us-east-1', maxAttempts: 1, credentials }), CANARY_BUCKET, s3Log);
    if (command.mode === 'execute') {
      const objectKey = restorationObjectKey(CANARY_GAME_ID, encoded.sha256);
      const put = await store.putIfAbsent(objectKey, encoded.body, 'application/gzip');
      if (put === 'exists') {
        const prior = await store.get(objectKey, CANARY_MAX_COMPRESSED_BYTES);
        if (!prior || sha256Buffer(prior.body) !== encoded.sha256) throw new Error('a conflicting restoration object was not overwritten');
      }
      const stored = await store.get(objectKey, CANARY_MAX_COMPRESSED_BYTES);
      if (!stored || sha256Buffer(stored.body) !== encoded.sha256 || stored.contentType !== 'application/gzip') {
        throw new Error('published object did not match the source bytes');
      }
      const pointer = {
        schema: 'props-source-restoration.v1' as const,
        gameId: CANARY_GAME_ID,
        objectKey,
        objectSha256: encoded.sha256,
        snapshotCount: counts.snapshotCount,
        closingCount: counts.closingCount,
        firstSeenCount: counts.firstSeenCount,
        snapshotChecksum: artifact.snapshots.checksum,
        closingChecksum: artifact.closing.checksum,
        firstSeenChecksum: artifact.firstSeen.checksum,
        checksum,
        provenance: 'relational_copy' as const,
        sourceCoverage: 'unavailable' as const,
        coverageComplete: false,
      };
      const pointerKey = restorationPointerKey(CANARY_GAME_ID);
      const pointerBody = Buffer.from(`${JSON.stringify(pointer)}\n`, 'utf8');
      if (pointerBody.length > CANARY_MAX_POINTER_BYTES) throw new Error('canary pointer exceeds the cap');
      const current = await store.get(pointerKey, CANARY_MAX_POINTER_BYTES);
      if (!current) {
        const written = await store.putPointer(pointerKey, pointerBody, { ifNoneMatch: '*' });
        if (written === 'conflict') throw new Error('canary pointer conflict was not overwritten');
        summary.pointerStatus = 'created';
      } else if (sha256Buffer(current.body) !== sha256Buffer(pointerBody)) {
        throw new Error('a preserved restoration artifact is not replaced');
      } else {
        summary.pointerStatus = 'idempotent';
      }
      summary.writes = summary.pointerStatus === 'created';
      summary.objectKey = objectKey;
      summary.pointerKey = pointerKey;
      summary.s3Attempts = s3Log.used;
      summary.s3Calls = s3Log.calls;
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      return;
    }
    const read = await readRestoration(store, CANARY_GAME_ID);
    if (read.pointer.checksum !== checksum || read.artifact.snapshots.checksum !== artifact.snapshots.checksum) {
      throw new Error('source reconciliation failed');
    }
    const envFile = process.env.COURT_CONTEXT_STORAGE_IT_ENV ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
    isolated = createStorageItPgClient(loadStorageItEnv(envFile));
    await isolated.connect();
    await ensureCanaryTables(isolated);
    const restored = await restoreArtifact(isolated, read.artifact, {
      snapshots: 'm10c2_canary.player_prop_snapshots_v2',
      closing: 'm10c2_canary.prop_decision_lines',
      firstSeen: 'm10c2_canary.prop_first_seen_lines',
    });
    await isolated.query("SET TIME ZONE 'UTC'");
    await isolated.query("SET DateStyle = 'ISO, YMD'");
    await isolated.query('SET extra_float_digits = 3');
    const snapshots = await readBack(isolated, 'm10c2_canary.player_prop_snapshots_v2', read.artifact.snapshots.columns, 'id::text');
    const closing = await readBack(isolated, 'm10c2_canary.prop_decision_lines', read.artifact.closing.columns, 'player_id, sportsbook, prop_type, side');
    const firstSeen = await readBack(isolated, 'm10c2_canary.prop_first_seen_lines', read.artifact.firstSeen.columns, 'player_id, sportsbook, prop_type, side');
    summary.restored = restored;
    summary.cellsMatch = rowsEqual(snapshots, read.artifact.snapshots.rows) && rowsEqual(closing, read.artifact.closing.rows) && rowsEqual(firstSeen, read.artifact.firstSeen.rows);
    summary.sourceMatch = restorationChecksum(read.artifact) === checksum;
    summary.objectKey = read.pointer.objectKey;
    summary.s3Attempts = s3Log.used;
    summary.s3Calls = s3Log.calls;
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    if (summary.cellsMatch !== true || summary.sourceMatch !== true) throw new Error('isolated restoration did not match the archive');
  } finally {
    writeFileSync(transferFile, JSON.stringify(transfer));
    writeFileSync(s3File, JSON.stringify(s3Log));
    await client.end().catch(() => undefined);
    if (isolated) {
      await isolated.query('DROP TABLE IF EXISTS m10c2_canary.player_prop_snapshots_v2').catch(() => undefined);
      await isolated.query('DROP TABLE IF EXISTS m10c2_canary.prop_decision_lines').catch(() => undefined);
      await isolated.query('DROP TABLE IF EXISTS m10c2_canary.prop_first_seen_lines').catch(() => undefined);
      await isolated.query('DROP SCHEMA IF EXISTS m10c2_canary').catch(() => undefined);
      await isolated.end().catch(() => undefined);
    }
  }
}

async function ensureCanaryTables(client: pg.Client): Promise<void> {
  await client.query('CREATE SCHEMA IF NOT EXISTS m10c2_canary');
  await client.query('DROP TABLE IF EXISTS m10c2_canary.player_prop_snapshots_v2');
  await client.query('DROP TABLE IF EXISTS m10c2_canary.prop_decision_lines');
  await client.query('DROP TABLE IF EXISTS m10c2_canary.prop_first_seen_lines');
  await client.query(`
    CREATE TABLE m10c2_canary.player_prop_snapshots_v2 (
      id uuid PRIMARY KEY, game_id integer NOT NULL, player_id integer NOT NULL, player_name text, team_id integer,
      sportsbook text, prop_type text, market_type text, side text, line_value numeric, odds_american integer,
      odds_decimal numeric, implied_probability numeric, fetched_at timestamptz NOT NULL, raw_json jsonb,
      pull_run_id bigint, observed_at timestamptz, controller_enqueued_at timestamptz, provider_updated_at timestamptz,
      observation_clock text
    )
  `);
  await client.query(`
    CREATE TABLE m10c2_canary.prop_decision_lines (
      game_id text NOT NULL, player_id text NOT NULL, player_name text, team_id integer, sportsbook text NOT NULL,
      prop_type text NOT NULL, market_type text, side text NOT NULL, line_value numeric, odds_american integer,
      odds_decimal numeric, implied_probability numeric, decision_at timestamptz NOT NULL, game_start_time timestamptz NOT NULL,
      materialized_at timestamptz NOT NULL, decision_clock text,
      PRIMARY KEY (game_id, player_id, sportsbook, prop_type, side)
    )
  `);
  await client.query(`
    CREATE TABLE m10c2_canary.prop_first_seen_lines (
      game_id text NOT NULL, player_id text NOT NULL, player_name text, team_id integer, sportsbook text NOT NULL,
      prop_type text NOT NULL, market_type text, side text NOT NULL, line_value numeric, odds_american integer,
      odds_decimal numeric, implied_probability numeric, first_seen_at timestamptz NOT NULL, first_seen_clock text NOT NULL,
      game_start_time timestamptz NOT NULL, materialized_at timestamptz NOT NULL,
      PRIMARY KEY (game_id, player_id, sportsbook, prop_type, side)
    )
  `);
}

async function readBack(client: pg.Client, relation: string, columns: readonly string[], orderBy: string): Promise<RestorationCell[][]> {
  if (!relation.startsWith('m10c2_canary.')) throw new Error('canary restoration refuses a production relation');
  const select = columns.map((column) => `"${column}"::text`).join(', ');
  const found = await client.query<Record<string, string | null>>(`SELECT ${select} FROM ${relation} ORDER BY ${orderBy}`);
  return found.rows.map((row) => columns.map((column) => row[column] ?? null));
}

async function main(): Promise<void> {
  const command = parseArchiveArgs(process.argv.slice(2));
  const target = assertArchivalTarget(command.target);
  if (target === 'canary') {
    await runCanary(command);
    return;
  }
  const envFile = process.env.COURT_CONTEXT_STORAGE_IT_ENV ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
  const config = loadStorageItEnv(envFile);
  const client = new pg.Client({
    host: config.pgHost,
    port: config.pgPort,
    database: config.pgDatabase,
    user: config.pgUser,
    password: config.pgPassword,
    ssl: false,
    connectionTimeoutMillis: 8000,
    query_timeout: 8000,
  });
  try {
    await client.connect();
    const attempts = await loadAttempts(client, command.gameId);
    const ids = attempts.map((attempt) => attempt.pullRunId);
    const planned = attempts.filter((attempt) => attempt.coverage !== 'post_tip').map((attempt) => attempt.pullRunId);
    const result = await runArchiveOperation({
      command,
      bucket: config.s3Bucket,
      host: config.pgHost,
      client,
      store: s3PropsObjectStore(createStorageItS3Client(config), config.s3Bucket),
      attempts,
      claimedPlan: planned,
      claimedPullIds: ids,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (process.argv[1]?.endsWith('historical-props-archive.ts')) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'archival command failed';
    process.stderr.write(`${message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]')}\n`);
    process.exitCode = 1;
  });
}
