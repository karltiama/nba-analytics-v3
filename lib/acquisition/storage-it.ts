/**
 * Isolated loopback Postgres and S3 settings for storage integration tests.
 *
 * The checks run before a client is constructed. A developer shell that still
 * has production credentials does not get to choose the endpoint: this module
 * reads one env file and rejects every other host, port, database, and bucket.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import pg from 'pg';

export const STORAGE_IT_PG_HOST = '127.0.0.1';
export const STORAGE_IT_PG_PORT = 55432;
export const STORAGE_IT_PG_DATABASE = 'court_context_storage_it';
export const STORAGE_IT_S3_ENDPOINT = 'http://127.0.0.1:9000';
export const STORAGE_IT_BUCKET = 'court-context-storage-it';
export const STORAGE_BENCH_BUCKET = 'court-context-storage-bench';
export const STORAGE_BENCH_DATABASES = [
  'court_context_storage_bench_ingest',
  'court_context_storage_bench_retain',
  'court_context_storage_bench_vacuum',
] as const;

export function isStorageBenchDatabase(name: string): name is (typeof STORAGE_BENCH_DATABASES)[number] {
  return (STORAGE_BENCH_DATABASES as readonly string[]).includes(name);
}

const PRODUCTION_MARKER = /supabase\.(com|co)|amazonaws\.com|nba-analytics-data-260029269390|pooler\.supabase/i;

export class StorageItConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageItConfigError';
  }
}

export type StorageItConfig = {
  pgHost: string;
  pgPort: number;
  pgDatabase: string;
  pgUser: string;
  pgPassword: string;
  pgIngestUser: string;
  pgIngestPassword: string;
  pgRetentionUser: string;
  pgRetentionPassword: string;
  s3Endpoint: string;
  s3Bucket: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  psqlBin: string;
};

function required(value: string | undefined, field: string): string {
  if (value == null || value.trim() === '') throw new StorageItConfigError(`${field} is required`);
  return value.trim();
}

function assertIsolated(input: StorageItConfig, database: string, bucket: string): void {
  const fields: Record<string, string> = {
    pgHost: input.pgHost,
    pgDatabase: input.pgDatabase,
    pgUser: input.pgUser,
    pgPassword: input.pgPassword,
    pgIngestUser: input.pgIngestUser,
    pgIngestPassword: input.pgIngestPassword,
    pgRetentionUser: input.pgRetentionUser,
    pgRetentionPassword: input.pgRetentionPassword,
    s3Endpoint: input.s3Endpoint,
    s3Bucket: input.s3Bucket,
    s3AccessKeyId: input.s3AccessKeyId,
    s3SecretAccessKey: input.s3SecretAccessKey,
    psqlBin: input.psqlBin,
  };
  for (const [field, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || value.length === 0) throw new StorageItConfigError(`${field} is required`);
    if (PRODUCTION_MARKER.test(value)) throw new StorageItConfigError(`${field} matches a production marker`);
    if (value.includes('://') && field !== 's3Endpoint') throw new StorageItConfigError(`${field} must not be a URL`);
  }
  if (input.pgHost !== STORAGE_IT_PG_HOST) throw new StorageItConfigError('postgres host is not the isolated loopback');
  if (input.pgPort !== STORAGE_IT_PG_PORT) throw new StorageItConfigError('postgres port is not 55432');
  if (input.pgDatabase !== database) throw new StorageItConfigError('postgres database is not the isolated database');
  if (input.s3Endpoint !== STORAGE_IT_S3_ENDPOINT) throw new StorageItConfigError('s3 endpoint is not the isolated loopback');
  if (input.s3Bucket !== bucket) throw new StorageItConfigError('s3 bucket is not the isolated bucket');
  if (input.pgUser === input.pgIngestUser) throw new StorageItConfigError('ingest role must not be the cluster superuser');
  if (input.pgRetentionUser !== 'court_context_retention') throw new StorageItConfigError('retention role is not the dedicated executor');
  if (input.pgRetentionPassword === input.pgPassword || input.pgRetentionPassword === input.pgIngestPassword) {
    throw new StorageItConfigError('retention credential must be distinct');
  }
}

/** Throws before any socket is opened. */
export function assertStorageItConfig(input: StorageItConfig): void {
  assertIsolated(input, STORAGE_IT_PG_DATABASE, STORAGE_IT_BUCKET);
}

/** The benchmark flag and one of three exact database names. Production endpoints stay rejected. */
export function assertStorageBenchConfig(input: StorageItConfig): void {
  if (process.env.COURT_CONTEXT_STORAGE_BENCH !== '1') throw new StorageItConfigError('benchmark execution is not enabled');
  if (!isStorageBenchDatabase(input.pgDatabase)) {
    throw new StorageItConfigError('postgres database is not the benchmark database');
  }
  assertIsolated(input, input.pgDatabase, STORAGE_BENCH_BUCKET);
}

/** Reads the dedicated file only. Process environment is not a credential source. */
export function loadStorageItEnv(filePath: string): StorageItConfig {
  const text = readFileSync(filePath, 'utf8');
  if (PRODUCTION_MARKER.test(text)) throw new StorageItConfigError('storage integration env file contains a production marker');
  const vars = new Map<string, string>();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) throw new StorageItConfigError('storage integration env file has an unreadable line');
    vars.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  const port = Number(required(vars.get('PGPORT'), 'PGPORT'));
  if (!Number.isInteger(port)) throw new StorageItConfigError('PGPORT is not an integer');
  const config: StorageItConfig = {
    pgHost: required(vars.get('PGHOST'), 'PGHOST'),
    pgPort: port,
    pgDatabase: required(vars.get('PGDATABASE'), 'PGDATABASE'),
    pgUser: required(vars.get('PGUSER'), 'PGUSER'),
    pgPassword: required(vars.get('PGPASSWORD'), 'PGPASSWORD'),
    pgIngestUser: required(vars.get('PG_INGEST_USER'), 'PG_INGEST_USER'),
    pgIngestPassword: required(vars.get('PG_INGEST_PASSWORD'), 'PG_INGEST_PASSWORD'),
    pgRetentionUser: required(vars.get('PG_RETENTION_USER'), 'PG_RETENTION_USER'),
    pgRetentionPassword: required(vars.get('PG_RETENTION_PASSWORD'), 'PG_RETENTION_PASSWORD'),
    s3Endpoint: required(vars.get('S3_ENDPOINT'), 'S3_ENDPOINT'),
    s3Bucket: required(vars.get('S3_BUCKET'), 'S3_BUCKET'),
    s3AccessKeyId: required(vars.get('S3_ACCESS_KEY_ID'), 'S3_ACCESS_KEY_ID'),
    s3SecretAccessKey: required(vars.get('S3_SECRET_ACCESS_KEY'), 'S3_SECRET_ACCESS_KEY'),
    psqlBin: required(vars.get('PSQL_BIN'), 'PSQL_BIN'),
  };
  assertStorageItConfig(config);
  return config;
}

export function createStorageItS3Client(config: StorageItConfig): S3Client {
  assertStorageItConfig(config);
  return new S3Client({
    region: 'us-east-1',
    endpoint: config.s3Endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.s3AccessKeyId,
      secretAccessKey: config.s3SecretAccessKey,
    },
  });
}

export function createStorageItPgClient(config: StorageItConfig, user: 'owner' | 'ingest' | 'retention' = 'owner'): pg.Client {
  assertStorageItConfig(config);
  const login =
    user === 'owner'
      ? { user: config.pgUser, password: config.pgPassword }
      : user === 'ingest'
        ? { user: config.pgIngestUser, password: config.pgIngestPassword }
        : { user: config.pgRetentionUser, password: config.pgRetentionPassword };
  return new pg.Client({
    host: config.pgHost,
    port: config.pgPort,
    database: config.pgDatabase,
    user: login.user,
    password: login.password,
    ssl: false,
  });
}

function psql(config: StorageItConfig, args: string[]) {
  execFileSync(config.psqlBin, ['-h', config.pgHost, '-p', String(config.pgPort), '-U', config.pgUser, '-d', config.pgDatabase, '-v', 'ON_ERROR_STOP=1', ...args], {
    env: { ...process.env, PGPASSWORD: config.pgPassword, PGSSLMODE: 'disable' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const SCHEMA_FILES = [
  'db/schemas/MIGRATION_acquisition_requests.sql',
  'db/schemas/MIGRATION_display_scoreboard.sql',
  'db/schemas/MIGRATION_display_scoreboard_odds.sql',
  'db/schemas/MIGRATION_acquisition_parent_fk.sql',
  'db/schemas/MIGRATION_acquisition_retention_executor.sql',
] as const;

/** Applies the existing acquisition and display migrations. Does not edit them. */
export async function ensureStorageItSchema(config: StorageItConfig, repoRoot: string): Promise<void> {
  assertStorageItConfig(config);
  const client = createStorageItPgClient(config);
  await client.connect();
  try {
    const identity = await client.query<{
      version: string;
      database: string;
      addr: string;
      port: number;
      listen: string;
    }>(
      `SELECT current_setting('server_version') AS version,
              current_database() AS database,
              host(inet_server_addr()) AS addr,
              inet_server_port() AS port,
              current_setting('listen_addresses') AS listen`
    );
    const row = identity.rows[0];
    if (!row || !row.version.startsWith('17.') || row.database !== config.pgDatabase || row.addr !== config.pgHost || Number(row.port) !== config.pgPort || row.listen !== config.pgHost) {
      throw new StorageItConfigError('connected server is not the isolated PostgreSQL 17 cluster');
    }
    // Two test files apply this schema at once. The lock keeps CREATE OR REPLACE from colliding.
    await client.query('SELECT pg_advisory_lock($1)', [874213]);
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS raw;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          CREATE ROLE anon NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated NOLOGIN;
        END IF;
      END $$;
    `);
    for (const file of SCHEMA_FILES) {
      psql(config, ['-f', path.join(repoRoot, file)]);
    }
    await client.query(`SELECT set_config('storage_it.ingest_password', $1, false)`, [config.pgIngestPassword]);
    await client.query(`
      DO $$
      DECLARE
        ingest_password text := current_setting('storage_it.ingest_password');
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_ingest') THEN
          EXECUTE format(
            'CREATE ROLE court_context_ingest LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION PASSWORD %L',
            ingest_password
          );
        ELSE
          EXECUTE format('ALTER ROLE court_context_ingest PASSWORD %L', ingest_password);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'storage_it_noread') THEN
          CREATE ROLE storage_it_noread NOLOGIN NOSUPERUSER;
        END IF;
      END $$;
    `);
    await client.query(`SELECT set_config('storage_it.ingest_password', '', false)`);
    await client.query(`SELECT set_config('storage_it.retention_password', $1, false)`, [config.pgRetentionPassword]);
    await client.query(`
      DO $$
      DECLARE
        retention_password text := current_setting('storage_it.retention_password');
      BEGIN
        EXECUTE format('ALTER ROLE court_context_retention PASSWORD %L', retention_password);
      END $$;
    `);
    await client.query(`SELECT set_config('storage_it.retention_password', '', false)`);
    await client.query('GRANT USAGE ON SCHEMA raw, display TO court_context_ingest');
    await client.query('GRANT SELECT, INSERT, UPDATE ON TABLE raw.acquisition_requests TO court_context_ingest');
    await client.query('REVOKE DELETE ON TABLE raw.acquisition_requests FROM court_context_ingest');
    await client.query('REVOKE ALL ON SCHEMA raw FROM storage_it_noread');
    await client.query('REVOKE ALL ON TABLE raw.acquisition_requests FROM storage_it_noread');
    await client.query('SELECT pg_advisory_unlock($1)', [874213]);
  } finally {
    await client.end();
  }
}

export async function ensureStorageItBucket(config: StorageItConfig): Promise<S3Client> {
  const client = createStorageItS3Client(config);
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
  await client.send(
    new PutBucketVersioningCommand({
      Bucket: config.s3Bucket,
      VersioningConfiguration: { Status: 'Enabled' },
    })
  );
  return client;
}
