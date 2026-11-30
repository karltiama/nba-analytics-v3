import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  STORAGE_IT_BUCKET,
  STORAGE_IT_PG_DATABASE,
  STORAGE_IT_PG_HOST,
  STORAGE_IT_PG_PORT,
  STORAGE_IT_S3_ENDPOINT,
  StorageItConfigError,
  STORAGE_BENCH_BUCKET,
  assertStorageBenchConfig,
  assertStorageItConfig,
  createStorageItPgClient,
  createStorageItS3Client,
  loadStorageItEnv,
  type StorageItConfig,
} from '@/lib/acquisition/storage-it';

const dirs: string[] = [];

function config(overrides: Partial<StorageItConfig> = {}): StorageItConfig {
  return {
    pgHost: STORAGE_IT_PG_HOST,
    pgPort: STORAGE_IT_PG_PORT,
    pgDatabase: STORAGE_IT_PG_DATABASE,
    pgUser: 'storage_it',
    pgPassword: 'local-owner-secret',
    pgIngestUser: 'court_context_ingest',
    pgIngestPassword: 'local-ingest-secret',
    pgRetentionUser: 'court_context_retention',
    pgRetentionPassword: 'local-retention-secret',
    s3Endpoint: STORAGE_IT_S3_ENDPOINT,
    s3Bucket: STORAGE_IT_BUCKET,
    s3AccessKeyId: 'storageitkey',
    s3SecretAccessKey: 'storageitsecret',
    psqlBin: '/opt/homebrew/opt/postgresql@17/bin/psql',
    ...overrides,
  };
}

function writeEnv(contents: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'storage-it-'));
  dirs.push(dir);
  const file = path.join(dir, 'storage-it.env');
  writeFileSync(file, contents, { mode: 0o600 });
  return file;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('storage integration guard', () => {
  it('accepts only the isolated loopback settings', () => {
    expect(() => assertStorageItConfig(config())).not.toThrow();
    expect(() => assertStorageItConfig(config({ pgDatabase: 'court_context_storage_bench_vacuum', s3Bucket: STORAGE_BENCH_BUCKET }))).toThrow(StorageItConfigError);
  });

  it('accepts a benchmark database only when the benchmark flag is set', () => {
    const bench = config({ pgDatabase: 'court_context_storage_bench_vacuum', s3Bucket: STORAGE_BENCH_BUCKET });
    const previous = process.env.COURT_CONTEXT_STORAGE_BENCH;
    delete process.env.COURT_CONTEXT_STORAGE_BENCH;
    expect(() => assertStorageBenchConfig(bench)).toThrow(/not enabled/);
    process.env.COURT_CONTEXT_STORAGE_BENCH = '1';
    expect(() => assertStorageBenchConfig(bench)).not.toThrow();
    expect(() => assertStorageBenchConfig(config({ pgDatabase: 'court_context_storage_bench_other', s3Bucket: STORAGE_BENCH_BUCKET }))).toThrow(StorageItConfigError);
    expect(() => assertStorageBenchConfig(config({ pgDatabase: 'court_context_storage_bench_vacuum', s3Bucket: 'nba-analytics-data-260029269390' }))).toThrow(StorageItConfigError);
    expect(() => assertStorageBenchConfig(config({ pgHost: 'db.mbubzxjglvhaxikdghqb.supabase.co', pgDatabase: 'court_context_storage_bench_vacuum', s3Bucket: STORAGE_BENCH_BUCKET }))).toThrow(StorageItConfigError);
    if (previous == null) delete process.env.COURT_CONTEXT_STORAGE_BENCH;
    else process.env.COURT_CONTEXT_STORAGE_BENCH = previous;
  });

  it.each([
    ['supabase host', { pgHost: 'db.mbubzxjglvhaxikdghqb.supabase.co' }],
    ['pooler host', { pgHost: 'aws-1-us-east-2.pooler.supabase.com' }],
    ['port 5432', { pgPort: 5432 }],
    ['port 6543', { pgPort: 6543 }],
    ['localhost alias', { pgHost: 'localhost' }],
    ['wrong database', { pgDatabase: 'postgres' }],
    ['production bucket', { s3Bucket: 'nba-analytics-data-260029269390' }],
    ['aws global endpoint', { s3Endpoint: 'https://s3.amazonaws.com' }],
    ['aws regional endpoint', { s3Endpoint: 'https://s3.us-east-1.amazonaws.com' }],
    ['empty owner password', { pgPassword: '' }],
    ['empty s3 secret', { s3SecretAccessKey: '' }],
    ['ingest user is the superuser', { pgIngestUser: 'storage_it' }],
    ['retention role renamed', { pgRetentionUser: 'storage_it' }],
    ['retention password reused', { pgRetentionPassword: 'local-owner-secret' }],
  ])('refuses %s before a client exists', (_name, overrides) => {
    const bad = config(overrides);
    expect(() => assertStorageItConfig(bad)).toThrow(StorageItConfigError);
    expect(() => createStorageItS3Client(bad)).toThrow(StorageItConfigError);
    expect(() => createStorageItPgClient(bad)).toThrow(StorageItConfigError);
  });

  it('does not read production variables from the process environment', () => {
    const previous = process.env.SUPABASE_DB_URL;
    const previousKey = process.env.AWS_ACCESS_KEY_ID;
    process.env.SUPABASE_DB_URL = 'postgres://user:secret@aws-1-us-east-2.pooler.supabase.com:6543/postgres';
    process.env.AWS_ACCESS_KEY_ID = 'AKIAPRODUCTIONEXAMPLE';
    try {
      const file = writeEnv(
        [
          'PGHOST=127.0.0.1',
          'PGPORT=55432',
          'PGDATABASE=court_context_storage_it',
          'PGUSER=storage_it',
          'PGPASSWORD=local-owner-secret',
          'PG_INGEST_USER=court_context_ingest',
          'PG_INGEST_PASSWORD=local-ingest-secret',
          'PG_RETENTION_USER=court_context_retention',
          'PG_RETENTION_PASSWORD=local-retention-secret',
          'S3_ENDPOINT=http://127.0.0.1:9000',
          'S3_BUCKET=court-context-storage-it',
          'S3_ACCESS_KEY_ID=storageitkey',
          'S3_SECRET_ACCESS_KEY=storageitsecret',
          'PSQL_BIN=/opt/homebrew/opt/postgresql@17/bin/psql',
        ].join('\n')
      );
      const loaded = loadStorageItEnv(file);
      expect(loaded.pgHost).toBe('127.0.0.1');
      expect(loaded.pgPort).toBe(55432);
      expect(loaded.s3AccessKeyId).toBe('storageitkey');
      expect(JSON.stringify(loaded)).not.toContain('supabase');
      expect(JSON.stringify(loaded)).not.toContain('AKIAPRODUCTIONEXAMPLE');
    } finally {
      if (previous == null) delete process.env.SUPABASE_DB_URL;
      else process.env.SUPABASE_DB_URL = previous;
      if (previousKey == null) delete process.env.AWS_ACCESS_KEY_ID;
      else process.env.AWS_ACCESS_KEY_ID = previousKey;
    }
  });

  it('refuses an env file that names the production bucket', () => {
    const file = writeEnv('S3_BUCKET=nba-analytics-data-260029269390\n');
    expect(() => loadStorageItEnv(file)).toThrow(/production marker/);
  });

  it('ships an example with the isolated endpoints and no secrets', () => {
    const example = readFileSync(path.resolve(__dirname, '../storage-it.env.example'), 'utf8');
    expect(example).toContain('PGHOST=127.0.0.1');
    expect(example).toContain('PGPORT=55432');
    expect(example).toContain('S3_ENDPOINT=http://127.0.0.1:9000');
    expect(example).toContain('S3_BUCKET=court-context-storage-it');
    expect(example).not.toContain('nba-analytics-data-260029269390');
    expect(example).not.toMatch(/supabase/i);
    expect(() => loadStorageItEnv(path.resolve(__dirname, '../storage-it.env.example'))).toThrow(StorageItConfigError);
  });
});
