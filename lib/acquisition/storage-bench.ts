/**
 * Opt-in storage benchmark for the isolated cluster.
 *
 * It creates three exact databases and one exact bucket. It does not open a
 * production connection, and it deletes only through runIsolatedAcquisitionRetention.
 * Ordinary VACUUM runs only on the vacuum scenario database.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { CreateBucketCommand, DeleteObjectsCommand, HeadBucketCommand, ListObjectsV2Command, PutBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { archiveEnvelope } from '@/lib/acquisition/archive';
import { acquisitionColdKey } from '@/lib/acquisition/cold-ledger';
import { captureFetch } from '@/lib/acquisition/capture';
import { buildEnvelope } from '@/lib/acquisition/envelope';
import { ledgerRowFromEnvelope } from '@/lib/acquisition/ledger';
import { createPgAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { runIsolatedAcquisitionRetention } from '@/lib/acquisition/retention-executor';
import { S3AcqArchiveStore } from '@/lib/acquisition/s3-store';
import {
  STORAGE_BENCH_BUCKET,
  STORAGE_BENCH_DATABASES,
  StorageItConfigError,
  assertStorageBenchConfig,
  assertStorageItConfig,
  createStorageItPgClient,
  isStorageBenchDatabase,
  loadStorageItEnv,
  type StorageItConfig,
} from '@/lib/acquisition/storage-it';

export const STORAGE_BENCH_SEED = 20261130;
const DAY_MS = 24 * 60 * 60 * 1000;
const FAMILIES = ['games', 'box_scores', 'game_odds', 'player_props', 'injuries'] as const;
const COLLECTORS = ['game-status-sync', 'scoreboard-collector', 'odds-collector'] as const;
const SCHEMA_FILES = [
  'db/schemas/MIGRATION_acquisition_requests.sql',
  'db/schemas/MIGRATION_display_scoreboard.sql',
  'db/schemas/MIGRATION_display_scoreboard_odds.sql',
  'db/schemas/MIGRATION_acquisition_parent_fk.sql',
  'db/schemas/MIGRATION_acquisition_retention_executor.sql',
] as const;

export type BenchScenario = 'ingest' | 'retain' | 'vacuum';
export type BenchMode = 'smoke' | 'representative';
export type BenchRole = 'eligible' | 'hot' | 'pinned' | 'unresolved' | 'parent' | 'child';

export type PlannedRow = {
  id: string;
  role: BenchRole;
  started: string;
  family: (typeof FAMILIES)[number];
  collector: (typeof COLLECTORS)[number];
  scopeKind: 'date' | 'game';
  scopeId: string;
  body: string;
  parentId: string | null;
  pullRunId: string;
  pageIndex: number;
};

type Population = {
  eligible: number;
  pinned: number;
  hot: number;
  unresolved: number;
  parents: number;
  cycleEligible: number;
  cycleHot: number;
  cyclePinned: number;
  cycles: number;
};

export function benchPopulation(mode: BenchMode): Population {
  if (mode === 'smoke') {
    return { eligible: 30, pinned: 4, hot: 8, unresolved: 2, parents: 2, cycleEligible: 10, cycleHot: 2, cyclePinned: 1, cycles: 1 };
  }
  return {
    eligible: 15338,
    pinned: 315,
    hot: 4287,
    unresolved: 40,
    parents: 20,
    cycleEligible: 2000,
    cycleHot: 50,
    cyclePinned: 40,
    cycles: 5,
  };
}

export function benchDatabase(scenario: BenchScenario): (typeof STORAGE_BENCH_DATABASES)[number] {
  if (scenario === 'ingest') return 'court_context_storage_bench_ingest';
  if (scenario === 'retain') return 'court_context_storage_bench_retain';
  return 'court_context_storage_bench_vacuum';
}

function at(originMs: number, days: number, seconds: number): string {
  return new Date(originMs + days * DAY_MS + seconds * 1000).toISOString();
}

function requestId(scenario: BenchScenario, phase: string, role: BenchRole, index: number): string {
  const hex = createHash('sha256').update(`${STORAGE_BENCH_SEED}|${scenario}|${phase}|${role}|${index}`).digest('hex');
  return `b${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function plannedRow(input: {
  scenario: BenchScenario;
  phase: string;
  role: BenchRole;
  index: number;
  started: string;
  parentId?: string | null;
}): PlannedRow {
  const family = FAMILIES[input.index % FAMILIES.length]!;
  const width = input.index % 5 === 0 ? 1500 : input.index % 3 === 0 ? 800 : 280;
  const scopeKind = input.index % 4 === 0 ? 'game' : 'date';
  return {
    id: requestId(input.scenario, input.phase, input.role, input.index),
    role: input.role,
    started: input.started,
    family,
    collector: COLLECTORS[input.index % COLLECTORS.length]!,
    scopeKind,
    scopeId: scopeKind === 'game' ? `g${(input.index % 400) + 1}` : input.started.slice(0, 10),
    body: JSON.stringify({ family, scope: input.index % 400, n: input.index, pad: 'x'.repeat(width) }),
    parentId: input.parentId ?? null,
    pullRunId: `run-${input.scenario}-${input.role}-${Math.floor(input.index / 4)}`,
    pageIndex: input.index % 4,
  };
}

export function buildFixturePlan(input: {
  mode: BenchMode;
  scenario: BenchScenario;
  phase: 'initial' | number;
  originMs: number;
}): PlannedRow[] {
  const pop = benchPopulation(input.mode);
  const phase = input.phase === 'initial' ? 'initial' : `cycle-${input.phase}`;
  const rows: PlannedRow[] = [];
  if (input.phase === 'initial') {
    for (let i = 0; i < pop.eligible; i += 1) rows.push(plannedRow({ ...input, phase, role: 'eligible', index: i, started: at(input.originMs, -40, i) }));
    for (let i = 0; i < pop.pinned; i += 1) rows.push(plannedRow({ ...input, phase, role: 'pinned', index: i, started: at(input.originMs, -20, i) }));
    for (let i = 0; i < pop.hot; i += 1) rows.push(plannedRow({ ...input, phase, role: 'hot', index: i, started: at(input.originMs, -3, i) }));
    for (let i = 0; i < pop.unresolved; i += 1) rows.push(plannedRow({ ...input, phase, role: 'unresolved', index: i, started: at(input.originMs, -18, i) }));
    for (let i = 0; i < pop.parents; i += 1) {
      const parent = plannedRow({ ...input, phase, role: 'parent', index: i, started: at(input.originMs, -17, i) });
      rows.push(parent);
      rows.push(plannedRow({ ...input, phase, role: 'child', index: i, started: at(input.originMs, -17, i + 60), parentId: parent.id }));
    }
    return rows;
  }
  const cycle = input.phase;
  for (let i = 0; i < pop.cycleEligible; i += 1) {
    rows.push(plannedRow({ ...input, phase, role: 'eligible', index: i, started: at(input.originMs, -30 + cycle, i) }));
  }
  for (let i = 0; i < pop.cycleHot; i += 1) rows.push(plannedRow({ ...input, phase, role: 'hot', index: i, started: at(input.originMs, -2, i) }));
  for (let i = 0; i < pop.cyclePinned; i += 1) {
    rows.push(plannedRow({ ...input, phase, role: 'pinned', index: i, started: at(input.originMs, -19, cycle * 3600 + i) }));
  }
  return rows;
}

export function loadStorageBenchConfig(filePath: string, scenario: BenchScenario): StorageItConfig {
  const it = loadStorageItEnv(filePath);
  const config = { ...it, pgDatabase: benchDatabase(scenario), s3Bucket: STORAGE_BENCH_BUCKET };
  assertStorageBenchConfig(config);
  return config;
}

function benchClient(config: StorageItConfig, user: 'owner' | 'retention' = 'owner'): pg.Client {
  assertStorageBenchConfig(config);
  const login = user === 'owner' ? { user: config.pgUser, password: config.pgPassword } : { user: config.pgRetentionUser, password: config.pgRetentionPassword };
  return new pg.Client({
    host: config.pgHost,
    port: config.pgPort,
    database: config.pgDatabase,
    user: login.user,
    password: login.password,
    ssl: false,
  });
}

function benchS3(config: StorageItConfig): S3Client {
  assertStorageBenchConfig(config);
  return new S3Client({
    region: 'us-east-1',
    endpoint: config.s3Endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: config.s3AccessKeyId, secretAccessKey: config.s3SecretAccessKey },
  });
}

function psql(config: StorageItConfig, args: string[]) {
  assertStorageBenchConfig(config);
  execFileSync(config.psqlBin, ['-h', config.pgHost, '-p', String(config.pgPort), '-U', config.pgUser, '-d', config.pgDatabase, '-v', 'ON_ERROR_STOP=1', ...args], {
    env: { ...process.env, PGPASSWORD: config.pgPassword, PGSSLMODE: 'disable' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export async function recreateBenchDatabase(itConfig: StorageItConfig, scenario: BenchScenario): Promise<void> {
  assertStorageItConfig(itConfig);
  const database = benchDatabase(scenario);
  if (!isStorageBenchDatabase(database)) throw new StorageItConfigError('postgres database is not the benchmark database');
  const client = createStorageItPgClient(itConfig);
  await client.connect();
  try {
    await client.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [database]);
    await client.query(`DROP DATABASE IF EXISTS ${database}`);
    await client.query(`CREATE DATABASE ${database}`);
  } finally {
    await client.end();
  }
}

async function ensureBenchSchema(config: StorageItConfig, repoRoot: string): Promise<void> {
  assertStorageBenchConfig(config);
  const client = benchClient(config);
  await client.connect();
  try {
    const identity = await client.query<{ version: string; database: string; addr: string; port: number; listen: string }>(
      `SELECT current_setting('server_version') AS version,
              current_database() AS database,
              host(inet_server_addr()) AS addr,
              inet_server_port() AS port,
              current_setting('listen_addresses') AS listen`
    );
    const row = identity.rows[0];
    if (!row || !row.version.startsWith('17.') || row.database !== config.pgDatabase || row.addr !== '127.0.0.1' || Number(row.port) !== 55432 || row.listen !== '127.0.0.1') {
      throw new StorageItConfigError('connected server is not the isolated PostgreSQL 17 cluster');
    }
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS raw;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      END $$;
    `);
    for (const file of SCHEMA_FILES) psql(config, ['-f', path.join(repoRoot, file)]);
    await client.query(`SELECT set_config('storage_it.ingest_password', $1, false)`, [config.pgIngestPassword]);
    await client.query(`
      DO $$
      DECLARE ingest_password text := current_setting('storage_it.ingest_password');
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_ingest') THEN
          EXECUTE format('CREATE ROLE court_context_ingest LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION PASSWORD %L', ingest_password);
        ELSE
          EXECUTE format('ALTER ROLE court_context_ingest PASSWORD %L', ingest_password);
        END IF;
      END $$;
    `);
    await client.query(`SELECT set_config('storage_it.ingest_password', '', false)`);
    await client.query(`SELECT set_config('storage_it.retention_password', $1, false)`, [config.pgRetentionPassword]);
    await client.query(`
      DO $$
      DECLARE retention_password text := current_setting('storage_it.retention_password');
      BEGIN
        EXECUTE format('ALTER ROLE court_context_retention PASSWORD %L', retention_password);
      END $$;
    `);
    await client.query(`SELECT set_config('storage_it.retention_password', '', false)`);
    await client.query('GRANT USAGE ON SCHEMA raw, display TO court_context_ingest');
    await client.query('GRANT SELECT, INSERT, UPDATE ON TABLE raw.acquisition_requests TO court_context_ingest');
    await client.query('REVOKE DELETE ON TABLE raw.acquisition_requests FROM court_context_ingest');
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_freespacemap');
    } catch {
      // Free-space numbers stay null when the local contrib package is absent.
    }
  } finally {
    await client.end();
  }
}

async function ensureBenchBucket(config: StorageItConfig): Promise<void> {
  const client = benchS3(config);
  let exists = true;
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.s3Bucket }));
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    const name = (err as { name?: string }).name;
    if (status === 404 || name === 'NotFound' || name === 'NoSuchBucket') exists = false;
    else throw err;
  }
  if (!exists) await client.send(new CreateBucketCommand({ Bucket: config.s3Bucket }));
  await client.send(new PutBucketVersioningCommand({ Bucket: config.s3Bucket, VersioningConfiguration: { Status: 'Enabled' } }));
  client.destroy();
}

export type StorageSnapshot = {
  label: string;
  exactRows: number;
  databaseBytes: number;
  heapBytes: number;
  indexBytes: number;
  tableBytes: number;
  totalRelationBytes: number;
  toastBytes: number;
  indexes: { name: string; bytes: number }[];
  liveTuples: number;
  deadTuples: number;
  insertedTuples: number;
  deletedTuples: number;
  lastVacuum: string | null;
  lastAnalyze: string | null;
  vacuumCount: number;
  analyzeCount: number;
  avgRowBytes: number | null;
  freeHeapBytes: number | null;
  freeIndexBytes: number | null;
  s3Objects: number;
  s3Bytes: number;
};

async function freeBytes(client: pg.Client, relation: string): Promise<number | null> {
  try {
    const result = await client.query<{ avail: string }>(`SELECT coalesce(sum(avail), 0)::text AS avail FROM pg_freespace($1::regclass)`, [relation]);
    return Number(result.rows[0]?.avail ?? 0);
  } catch {
    return null;
  }
}

async function deletePrefix(client: S3Client, bucket: string, prefix: string): Promise<void> {
  if (bucket !== STORAGE_BENCH_BUCKET) throw new StorageItConfigError('s3 bucket is not the isolated bucket');
  let token: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    const keys = (page.Contents ?? []).map((item) => item.Key).filter((key): key is string => Boolean(key));
    await deleteKeys(client, bucket, keys);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

async function deleteKeys(client: S3Client, bucket: string, keys: readonly string[]): Promise<void> {
  if (bucket !== STORAGE_BENCH_BUCKET) throw new StorageItConfigError('s3 bucket is not the isolated bucket');
  for (let offset = 0; offset < keys.length; offset += 1000) {
    const chunk = keys.slice(offset, offset + 1000);
    if (chunk.length === 0) continue;
    await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true } }));
  }
}

async function listPrefix(client: S3Client, bucket: string, prefix: string): Promise<{ objects: number; bytes: number }> {
  let token: string | undefined;
  let objects = 0;
  let bytes = 0;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    for (const item of page.Contents ?? []) {
      objects += 1;
      bytes += item.Size ?? 0;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return { objects, bytes };
}

async function snapshot(client: pg.Client, s3: S3Client, bucket: string, prefix: string, label: string): Promise<StorageSnapshot> {
  const sizes = await client.query<{
    database_bytes: string;
    heap_bytes: string;
    index_bytes: string;
    table_bytes: string;
    total_bytes: string;
    exact_rows: string;
    avg_row: string | null;
  }>(
    `SELECT pg_database_size(current_database())::text AS database_bytes,
            pg_relation_size('raw.acquisition_requests')::text AS heap_bytes,
            pg_indexes_size('raw.acquisition_requests')::text AS index_bytes,
            pg_table_size('raw.acquisition_requests')::text AS table_bytes,
            pg_total_relation_size('raw.acquisition_requests')::text AS total_bytes,
            (SELECT count(*)::text FROM raw.acquisition_requests) AS exact_rows,
            (SELECT avg(pg_column_size(r))::text FROM raw.acquisition_requests r) AS avg_row`
  );
  const indexes = await client.query<{ name: string; bytes: string }>(
    `SELECT c.relname AS name, pg_relation_size(c.oid)::text AS bytes
     FROM pg_class c
     JOIN pg_index i ON i.indexrelid = c.oid
     WHERE i.indrelid = 'raw.acquisition_requests'::regclass
     ORDER BY c.relname`
  );
  const stats = await client.query<{
    live: string;
    dead: string;
    ins: string;
    del: string;
    last_vacuum: string | null;
    last_analyze: string | null;
    vacuum_count: string;
    analyze_count: string;
  }>(
    `SELECT n_live_tup::text AS live, n_dead_tup::text AS dead, n_tup_ins::text AS ins, n_tup_del::text AS del,
            last_vacuum::text, last_analyze::text, vacuum_count::text, analyze_count::text
     FROM pg_stat_user_tables WHERE relid = 'raw.acquisition_requests'::regclass`
  );
  const listed = await listPrefix(s3, bucket, prefix);
  const size = sizes.rows[0];
  const stat = stats.rows[0];
  const heap = Number(size?.heap_bytes ?? 0);
  const table = Number(size?.table_bytes ?? 0);
  let freeIndex = 0;
  let freeIndexKnown = true;
  for (const index of indexes.rows) {
    const avail = await freeBytes(client, `raw.${index.name}`);
    if (avail == null) freeIndexKnown = false;
    else freeIndex += avail;
  }
  return {
    label,
    exactRows: Number(size?.exact_rows ?? 0),
    databaseBytes: Number(size?.database_bytes ?? 0),
    heapBytes: heap,
    indexBytes: Number(size?.index_bytes ?? 0),
    tableBytes: table,
    totalRelationBytes: Number(size?.total_bytes ?? 0),
    toastBytes: Math.max(0, table - heap),
    indexes: indexes.rows.map((index) => ({ name: index.name, bytes: Number(index.bytes) })),
    liveTuples: Number(stat?.live ?? 0),
    deadTuples: Number(stat?.dead ?? 0),
    insertedTuples: Number(stat?.ins ?? 0),
    deletedTuples: Number(stat?.del ?? 0),
    lastVacuum: stat?.last_vacuum ?? null,
    lastAnalyze: stat?.last_analyze ?? null,
    vacuumCount: Number(stat?.vacuum_count ?? 0),
    analyzeCount: Number(stat?.analyze_count ?? 0),
    avgRowBytes: size?.avg_row == null ? null : Number(size.avg_row),
    freeHeapBytes: await freeBytes(client, 'raw.acquisition_requests'),
    freeIndexBytes: freeIndexKnown ? freeIndex : null,
    s3Objects: listed.objects,
    s3Bytes: listed.bytes,
  };
}

async function mapPool<T>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await worker(items[index]!, index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
}

async function envelopeFor(row: PlannedRow) {
  let tick = 0;
  const origin = Date.parse(row.started);
  const stamps = [origin, origin + 1000, origin + 1200].map((value) => new Date(value));
  const capture = await captureFetch({
    url: `https://api.example.test/v1/${row.family}?date=${row.scopeId}`,
    fetchImpl: async () => new Response(row.body, { status: 200, headers: { 'content-type': 'application/json' } }),
    now: () => stamps[Math.min(tick++, stamps.length - 1)]!,
  });
  return buildEnvelope({
    collector: { name: row.collector, version: 'storage-bench' },
    provider: 'balldontlie',
    league: 'nba',
    endpoint_family: row.family,
    capture,
    page_index: row.pageIndex,
    identity: { request_id: row.id, pull_run_id: row.pullRunId, attempt: 1, parent_request_id: row.parentId },
    scope: { kind: row.scopeKind, scope_id: row.scopeId, season: 2026 },
    controller_enqueued_at: null,
  });
}

async function loadRows(input: {
  rows: PlannedRow[];
  owner: pg.Client;
  store: S3AcqArchiveStore;
  rawPrefix: string;
  log: (message: string) => void;
}): Promise<{ inserted: number; archived: number; durationMs: number }> {
  const started = Date.now();
  const archivedRows = input.rows.filter((row) => row.role !== 'child');
  const stored = new Map<string, { envelope: Awaited<ReturnType<typeof envelopeFor>>; outcome: Awaited<ReturnType<typeof archiveEnvelope>> }>();
  let archived = 0;
  await mapPool(archivedRows, 12, async (row) => {
    const envelope = await envelopeFor(row);
    const outcome = await archiveEnvelope({
      store: input.store,
      envelope,
      rawPrefix: input.rawPrefix,
      now: () => new Date(Date.parse(row.started) + 5000),
    });
    if (outcome.status !== 'ARCHIVED') throw new Error(outcome.status);
    stored.set(row.id, { envelope, outcome });
    archived += 1;
    if (archived % 1000 === 0) input.log(`archived ${archived}/${archivedRows.length}`);
  });
  const writer = createPgAcqLedgerWriter(input.owner);
  let inserted = 0;
  for (const row of input.rows) {
    if (row.role === 'child') {
      await input.owner.query(
        `INSERT INTO raw.acquisition_requests (
           request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
           scope_kind, scope_id, page_index, attempt, request_started_at, transport_error,
           archive_status, collector_name, collector_version, parent_request_id
         ) VALUES (
           $1, $2, 'balldontlie', 'nba', $3, $4,
           'date', $5, 0, 1, $6, 'synthetic child',
           'pending', $7, 'storage-bench', $8
         )`,
        [row.id, row.pullRunId, row.family, `/v1/${row.family}`, row.scopeId, row.started, row.collector, row.parentId]
      );
    } else {
      const prepared = stored.get(row.id);
      if (!prepared || prepared.outcome.status !== 'ARCHIVED') throw new Error(`missing archive ${row.id}`);
      await writer.insertRow(ledgerRowFromEnvelope(prepared.envelope, prepared.outcome));
    }
    inserted += 1;
    if (inserted % 1000 === 0) input.log(`inserted ${inserted}/${input.rows.length}`);
  }
  const parsed = input.rows.filter((row) => row.role !== 'child' && row.role !== 'unresolved').map((row) => row.id);
  const unresolved = input.rows.filter((row) => row.role === 'unresolved').map((row) => row.id);
  for (let offset = 0; offset < parsed.length; offset += 200) {
    const chunk = parsed.slice(offset, offset + 200);
    const result = await input.owner.query(
      `UPDATE raw.acquisition_requests SET parse_ok = true, parse_error = NULL
       WHERE request_id = ANY($1::text[]) AND archive_status = 'archived'`,
      [chunk]
    );
    if (result.rowCount !== chunk.length) throw new Error('parse update did not cover the archived chunk');
  }
  for (let offset = 0; offset < unresolved.length; offset += 200) {
    const chunk = unresolved.slice(offset, offset + 200);
    const result = await input.owner.query(
      `UPDATE raw.acquisition_requests SET parse_ok = false, parse_error = 'line missing'
       WHERE request_id = ANY($1::text[]) AND archive_status = 'archived'`,
      [chunk]
    );
    if (result.rowCount !== chunk.length) throw new Error('unresolved parse update did not cover the chunk');
  }
  for (const row of input.rows.filter((item) => item.role === 'pinned')) {
    await input.owner.query(
      `INSERT INTO display.scoreboard_games (
         game_id, season, season_type, season_type_source, et_date,
         home_team_id, visitor_team_id, lifecycle, games_request_id,
         first_observed_at, last_observed_at, last_changed_at, polling_state
       ) VALUES (
         $1, 2026, 'regular', 'request_season_type', $2::date,
         'home', 'away', 'final', $3,
         $4, $4, $4, 'complete'
       )`,
      [`game-${row.id}`, row.started.slice(0, 10), row.id, row.started]
    );
  }
  return { inserted, archived, durationMs: Date.now() - started };
}

type Drain = {
  batches: number;
  examined: number;
  deleted: number;
  blocked: Record<string, number>;
  replayed: number;
  stopped: boolean;
  durationMs: number;
  putBytes: number;
};

async function drain(input: {
  config: StorageItConfig;
  owner: pg.Client;
  retention: pg.Client;
  store: S3AcqArchiveStore;
  expectedEligible: number;
  log: (message: string) => void;
  budgetAt: number;
}): Promise<Drain> {
  const started = Date.now();
  const drain: Drain = { batches: 0, examined: 0, deleted: 0, blocked: {}, replayed: 0, stopped: false, durationMs: 0, putBytes: 0 };
  const limit = Math.ceil(input.expectedEligible / 25) + 5;
  for (let batch = 0; batch < limit; batch += 1) {
    if (Date.now() > input.budgetAt) {
      input.log('time budget reached during retention');
      break;
    }
    const report = await runIsolatedAcquisitionRetention({
      config: input.config,
      reader: input.owner,
      retention: input.retention,
      store: input.store,
      maxBatches: 1,
    });
    drain.batches += 1;
    drain.examined += report.deletedIds.length + report.blocked.length;
    drain.deleted += report.deletedIds.length;
    drain.replayed += report.replayed.length;
    for (const blocked of report.blocked) drain.blocked[blocked.reason] = (drain.blocked[blocked.reason] ?? 0) + 1;
    if (report.stopped || report.replayed.length !== report.deletedIds.length) {
      drain.stopped = true;
      break;
    }
    if (report.deletedIds.length === 0) break;
    if (drain.batches % 25 === 0) input.log(`deleted ${drain.deleted}`);
  }
  drain.durationMs = Date.now() - started;
  if (drain.deleted < input.expectedEligible && !drain.stopped && Date.now() <= input.budgetAt) {
    throw new Error(`retention deleted ${drain.deleted} of ${input.expectedEligible} eligible rows`);
  }
  return drain;
}

async function vacuumTable(client: pg.Client): Promise<void> {
  await client.query('VACUUM raw.acquisition_requests');
  await client.query('ANALYZE raw.acquisition_requests');
}

export type BenchCycle = {
  index: number;
  inserted: number;
  deleted: number;
  beforeVacuum: StorageSnapshot;
  afterVacuum: StorageSnapshot | null;
};

export type BenchScenarioResult = {
  scenario: BenchScenario;
  database: string;
  durationMs: number;
  loadMs: number;
  snapshots: StorageSnapshot[];
  cycles: BenchCycle[];
  retention: Drain | null;
  completed: boolean;
  s3Requests: Record<string, number>;
  putBytes: number;
  coldObjects: number;
  coldBytes: number;
};

function logLine(scenario: BenchScenario, message: string) {
  console.log(`[storage-bench ${scenario}] ${message}`);
}

async function runScenario(input: {
  mode: BenchMode;
  scenario: BenchScenario;
  itConfig: StorageItConfig;
  repoRoot: string;
  originMs: number;
}): Promise<BenchScenarioResult> {
  const population = benchPopulation(input.mode);
  const config = loadStorageBenchConfig(
    process.env.COURT_CONTEXT_STORAGE_IT_ENV ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env'),
    input.scenario
  );
  const budgetAt = Date.now() + (input.mode === 'smoke' ? 3 * 60 * 1000 : 45 * 60 * 1000);
  const started = Date.now();
  const prefix = `bench-${input.scenario}/`;
  await recreateBenchDatabase(input.itConfig, input.scenario);
  await ensureBenchSchema(config, input.repoRoot);
  await ensureBenchBucket(config);
  const owner = benchClient(config);
  const retention = benchClient(config, 'retention');
  const s3 = benchS3(config);
  const requests: Record<string, number> = {};
  let putBytes = 0;
  let coldObjects = 0;
  let coldBytes = 0;
  s3.middlewareStack.add(
    (next, context) => async (args) => {
      const name = context.commandName ?? 'unknown';
      requests[name] = (requests[name] ?? 0) + 1;
      const body = (args.input as { Body?: { byteLength?: number; length?: number }; Key?: string }).Body;
      const key = (args.input as { Key?: string }).Key ?? '';
      const size = body?.byteLength ?? body?.length ?? 0;
      if (name.includes('PutObject')) {
        putBytes += size;
        if (key.startsWith('ops-ledger/')) {
          coldObjects += 1;
          coldBytes += size;
        }
      }
      return next(args);
    },
    { step: 'initialize', name: 'benchCount' }
  );
  const store = new S3AcqArchiveStore({ bucket: config.s3Bucket, client: s3 });
  const planned = [
    buildFixturePlan({ mode: input.mode, scenario: input.scenario, phase: 'initial', originMs: input.originMs }),
    ...Array.from({ length: population.cycles }, (_, cycle) =>
      buildFixturePlan({ mode: input.mode, scenario: input.scenario, phase: cycle, originMs: input.originMs })
    ),
  ].flat();
  await deletePrefix(s3, config.s3Bucket, prefix);
  await deleteKeys(s3, config.s3Bucket, planned.filter((row) => row.role !== 'child').map((row) => acquisitionColdKey(row.id)));
  await owner.connect();
  await retention.connect();
  const snapshots: StorageSnapshot[] = [];
  const cycles: BenchCycle[] = [];
  let retentionTotal: Drain | null = null;
  let loadMs = 0;
  let completed = true;
  try {
    const initial = buildFixturePlan({ mode: input.mode, scenario: input.scenario, phase: 'initial', originMs: input.originMs });
    const loaded = await loadRows({ rows: initial, owner, store, rawPrefix: `bench-${input.scenario}`, log: (message) => logLine(input.scenario, message) });
    loadMs += loaded.durationMs;
    snapshots.push(await snapshot(owner, s3, config.s3Bucket, prefix, 'initial'));
    if (input.scenario !== 'ingest') {
      retentionTotal = await drain({
        config,
        owner,
        retention,
        store,
        expectedEligible: population.eligible,
        log: (message) => logLine(input.scenario, message),
        budgetAt,
      });
      snapshots.push(await snapshot(owner, s3, config.s3Bucket, prefix, 'after-initial-delete'));
      if (input.scenario === 'vacuum') {
        await vacuumTable(owner);
        snapshots.push(await snapshot(owner, s3, config.s3Bucket, prefix, 'after-initial-vacuum'));
      }
    }
    for (let cycle = 0; cycle < population.cycles; cycle += 1) {
      if (Date.now() > budgetAt) {
        completed = false;
        break;
      }
      const rows = buildFixturePlan({ mode: input.mode, scenario: input.scenario, phase: cycle, originMs: input.originMs });
      const cycleLoad = await loadRows({ rows, owner, store, rawPrefix: `bench-${input.scenario}`, log: (message) => logLine(input.scenario, message) });
      loadMs += cycleLoad.durationMs;
      let deleted = 0;
      if (input.scenario !== 'ingest') {
        const cycleDrain = await drain({
          config,
          owner,
          retention,
          store,
          expectedEligible: population.cycleEligible,
          log: (message) => logLine(input.scenario, `cycle ${cycle} ${message}`),
          budgetAt,
        });
        deleted = cycleDrain.deleted;
        retentionTotal = combineDrain(retentionTotal, cycleDrain);
        if (cycleDrain.stopped || cycleDrain.deleted < population.cycleEligible) completed = false;
      }
      const beforeVacuum = await snapshot(owner, s3, config.s3Bucket, prefix, `cycle-${cycle}-before-vacuum`);
      let afterVacuum: StorageSnapshot | null = null;
      if (input.scenario === 'vacuum') {
        await vacuumTable(owner);
        afterVacuum = await snapshot(owner, s3, config.s3Bucket, prefix, `cycle-${cycle}-after-vacuum`);
      }
      cycles.push({ index: cycle, inserted: cycleLoad.inserted, deleted, beforeVacuum, afterVacuum });
      logLine(input.scenario, `cycle ${cycle} inserted ${cycleLoad.inserted} deleted ${deleted}`);
    }
  } finally {
    await owner.end();
    await retention.end();
    s3.destroy();
  }
  if (retentionTotal) retentionTotal.putBytes = putBytes;
  logLine(input.scenario, `s3 requests ${JSON.stringify(requests)} putBytes ${putBytes}`);
  return {
    scenario: input.scenario,
    database: config.pgDatabase,
    durationMs: Date.now() - started,
    loadMs,
    snapshots,
    cycles,
    retention: retentionTotal,
    completed: completed && (retentionTotal == null || !retentionTotal.stopped),
    s3Requests: requests,
    putBytes,
    coldObjects,
    coldBytes,
  };
}

function combineDrain(left: Drain | null, right: Drain): Drain {
  if (!left) return right;
  const blocked = { ...left.blocked };
  for (const [reason, count] of Object.entries(right.blocked)) blocked[reason] = (blocked[reason] ?? 0) + count;
  return {
    batches: left.batches + right.batches,
    examined: left.examined + right.examined,
    deleted: left.deleted + right.deleted,
    blocked,
    replayed: left.replayed + right.replayed,
    stopped: left.stopped || right.stopped,
    durationMs: left.durationMs + right.durationMs,
    putBytes: left.putBytes + right.putBytes,
  };
}

export async function runStorageBenchmark(input: {
  mode: BenchMode;
  scenarios?: BenchScenario[];
  envFile?: string;
  repoRoot: string;
  originMs?: number;
}): Promise<{ mode: BenchMode; originMs: number; population: Population; scenarios: BenchScenarioResult[] }> {
  if (process.env.COURT_CONTEXT_STORAGE_BENCH !== '1' || process.env.COURT_CONTEXT_STORAGE_IT !== '1') {
    throw new StorageItConfigError('benchmark execution is not enabled');
  }
  const envFile = input.envFile ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
  const itConfig = loadStorageItEnv(envFile);
  const originMs = input.originMs ?? Date.now();
  const scenarios = input.scenarios ?? (['ingest', 'retain', 'vacuum'] as BenchScenario[]);
  const results: BenchScenarioResult[] = [];
  for (const scenario of scenarios) {
    results.push(await runScenario({ mode: input.mode, scenario, itConfig, repoRoot: input.repoRoot, originMs }));
  }
  return { mode: input.mode, originMs, population: benchPopulation(input.mode), scenarios: results };
}

export function defaultBenchEnvFile(): string {
  return process.env.COURT_CONTEXT_STORAGE_IT_ENV ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
}
