/**
 * Isolated loopback Postgres and S3 settings for storage integration tests.
 *
 * The checks run before a client is constructed. A developer shell that still
 * has production credentials does not get to choose the endpoint: this module
 * reads one env file and rejects every other host, port, database, and bucket.
 */

import { readFileSync } from 'node:fs';
import { S3Client } from '@aws-sdk/client-s3';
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

