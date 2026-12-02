import { describe, expect, it } from 'vitest';
import type { AcqArchiveStore } from '@/lib/acquisition/archive';
import { runAcquisitionRetentionEntry } from '@/lib/acquisition/retention-entry';
import { RetentionExecutionError, runIsolatedAcquisitionRetention } from '@/lib/acquisition/retention-executor';
import {
  APPROVED_RETENTION_BUCKET,
  APPROVED_RETENTION_HOST,
  APPROVED_RETENTION_PORT,
  APPROVED_RETENTION_S3_ENDPOINT,
  APPROVED_RETENTION_USER,
} from '@/lib/acquisition/retention-production';
import type { StorageItConfig } from '@/lib/acquisition/storage-it';

function productionConfig(overrides: Partial<StorageItConfig> = {}): StorageItConfig {
  return {
    pgHost: APPROVED_RETENTION_HOST,
    pgPort: APPROVED_RETENTION_PORT,
    pgDatabase: 'postgres',
    pgUser: APPROVED_RETENTION_USER,
    pgPassword: 'owner-secret',
    pgIngestUser: 'court_context_ingestion.mbubzxjglvhaxikdghqb',
    pgIngestPassword: 'ingest-secret',
    pgRetentionUser: 'court_context_retention',
    pgRetentionPassword: 'retention-secret',
    s3Endpoint: APPROVED_RETENTION_S3_ENDPOINT,
    s3Bucket: APPROVED_RETENTION_BUCKET,
    s3AccessKeyId: 'retention-runner',
    s3SecretAccessKey: 'retention-runner-secret',
    psqlBin: '/usr/bin/psql',
    ...overrides,
  };
}

function throwingStore(): AcqArchiveStore {
  const fail = () => {
    throw new Error('archive store was touched');
  };
  return { putIfAbsent: fail, head: fail, get: fail };
}

const reader = {
  query: async (sql: string) => {
    if (sql.includes('current_user')) return { rows: [{ current_user: 'court_context_retention' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  },
};

describe('production retention authorization', () => {
  it('stays disabled without an explicit target', async () => {
    await expect(runAcquisitionRetentionEntry({
      env: { ACQUISITION_RETENTION: 'execute', ACQUISITION_RETENTION_EXECUTE: 'authorized' },
      config: productionConfig(),
      reader,
      retention: reader,
      store: throwingStore(),
    })).resolves.toMatchObject({ status: 'disabled', deleted: 0 });
  });

  it('plans without publishing or deleting', async () => {
    await expect(runAcquisitionRetentionEntry({
      env: { ACQUISITION_RETENTION: 'plan', ACQUISITION_RETENTION_TARGET: 'production' },
      config: productionConfig(),
      reader,
      retention: reader,
      store: throwingStore(),
    })).resolves.toMatchObject({ status: 'planned', deleted: 0, batches: 0, considered: 0 });
  });

  it('rejects a production execute pointed at the isolated host', async () => {
    await expect(runAcquisitionRetentionEntry({
      env: {
        ACQUISITION_RETENTION: 'execute',
        ACQUISITION_RETENTION_EXECUTE: 'authorized',
        ACQUISITION_RETENTION_TARGET: 'production',
      },
      config: productionConfig({ pgHost: '127.0.0.1', pgPort: 55432, pgDatabase: 'court_context_storage_it' }),
      reader,
      retention: reader,
      store: throwingStore(),
    })).rejects.toBeInstanceOf(RetentionExecutionError);
  });

  it('rejects the approved host when execute is not authorized', async () => {
    await expect(runAcquisitionRetentionEntry({
      env: { ACQUISITION_RETENTION: 'execute', ACQUISITION_RETENTION_TARGET: 'production' },
      config: productionConfig(),
      reader,
      retention: reader,
      store: throwingStore(),
    })).resolves.toMatchObject({ status: 'disabled', deleted: 0 });
  });

  it('rejects an ingestion login and a different bucket', async () => {
    const env = {
      ACQUISITION_RETENTION: 'execute',
      ACQUISITION_RETENTION_EXECUTE: 'authorized',
      ACQUISITION_RETENTION_TARGET: 'production',
    } as NodeJS.ProcessEnv;
    await expect(runAcquisitionRetentionEntry({
      env,
      config: productionConfig({ pgUser: 'court_context_ingestion.mbubzxjglvhaxikdghqb' }),
      reader,
      retention: reader,
      store: throwingStore(),
    })).rejects.toThrow(/retention identity/);
    await expect(runAcquisitionRetentionEntry({
      env,
      config: productionConfig({ s3Bucket: 'court-context-storage-it' }),
      reader,
      retention: reader,
      store: throwingStore(),
    })).rejects.toThrow(/bucket/);
  });

  it('executes an authorized production scan without publishing or deleting when nothing is eligible', async () => {
    await expect(runAcquisitionRetentionEntry({
      env: {
        ACQUISITION_RETENTION: 'execute',
        ACQUISITION_RETENTION_EXECUTE: 'authorized',
        ACQUISITION_RETENTION_TARGET: 'production',
      },
      config: productionConfig(),
      reader,
      retention: reader,
      store: throwingStore(),
      maxBatches: 4,
    })).resolves.toMatchObject({ status: 'executed', deleted: 0, blocked: 0, batches: 0 });
  });

  it('rejects a production session that is not the retention role', async () => {
    const other = {
      query: async () => ({ rows: [{ current_user: 'postgres' }], rowCount: 1 }),
    };
    await expect(runAcquisitionRetentionEntry({
      env: { ACQUISITION_RETENTION: 'plan', ACQUISITION_RETENTION_TARGET: 'production' },
      config: productionConfig(),
      reader: other,
      retention: other,
      store: throwingStore(),
    })).rejects.toThrow(/retention identity/);
  });

  it('keeps the isolated executor on the loopback guard', async () => {
    await expect(runIsolatedAcquisitionRetention({
      config: productionConfig(),
      reader,
      retention: reader,
      store: throwingStore(),
    })).rejects.toThrow(/isolated|production marker|loopback|not enabled/i);
  });
});
