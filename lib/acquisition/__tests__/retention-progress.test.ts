import { describe, expect, it } from 'vitest';
import { runAcquisitionRetentionEntry } from '@/lib/acquisition/retention-entry';
import { runIsolatedAcquisitionRetention } from '@/lib/acquisition/retention-executor';
import {
  MemoryRetentionCursorStore,
  withExecutionDeadline,
} from '@/lib/acquisition/retention-progress';
import {
  APPROVED_RETENTION_BUCKET,
  APPROVED_RETENTION_HOST,
  APPROVED_RETENTION_PORT,
  APPROVED_RETENTION_S3_ENDPOINT,
  APPROVED_RETENTION_USER,
} from '@/lib/acquisition/retention-production';
import type { StorageItConfig } from '@/lib/acquisition/storage-it';

function productionConfig(): StorageItConfig {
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
  };
}

describe('retention scan progress', () => {
  it('lets one runner hold the lease and keeps the cursor when a run is interrupted', async () => {
    const store = new MemoryRetentionCursorStore();
    const now = new Date('2026-12-01T00:00:00.000Z');
    const held = await store.claim(now, 'runner-a');
    expect(held).not.toBeNull();
    await store.commit(held!.token, { startedAt: '1971-01-01T00:00:00.000000Z', requestId: 'blocked-0' });
    expect(await store.claim(now, 'runner-b')).toBeNull();
    await store.release(held!.token);

    const cursorStore = new MemoryRetentionCursorStore();
    const seeded = await cursorStore.claim(now, 'seed');
    await cursorStore.commit(seeded!.token, { startedAt: '1971-01-01T00:00:00.000000Z', requestId: 'blocked-0' });
    await cursorStore.release(seeded!.token);
    const reader = {
      async query(sql: string) {
        if (sql.includes('current_user')) return { rows: [{ current_user: 'court_context_retention' }], rowCount: 1 };
        throw new Error('interrupted');
      },
    };
    await expect(runAcquisitionRetentionEntry({
      env: {
        ACQUISITION_RETENTION: 'execute',
        ACQUISITION_RETENTION_EXECUTE: 'authorized',
        ACQUISITION_RETENTION_TARGET: 'production',
      },
      config: productionConfig(),
      reader,
      retention: reader,
      store: { putIfAbsent: async () => 'created', head: async () => null, get: async () => null },
      now,
      cursorStore,
    })).rejects.toThrow('interrupted');
    const restarted = await cursorStore.claim(new Date('2026-12-01T00:01:00.000Z'), 'runner-c');
    expect(restarted?.cursor).toEqual({ startedAt: '1971-01-01T00:00:00.000000Z', requestId: 'blocked-0' });
  });

  it('stops a slow archive read at the execution deadline', async () => {
    const started = Date.now();
    await expect(withExecutionDeadline(new Promise(() => undefined), started + 30)).rejects.toThrow('execution_deadline');
    expect(Date.now() - started).toBeLessThan(500);

    const hanging = {
      async query() {
        throw new Error('database scan started after the deadline');
      },
    };
    const report = await runIsolatedAcquisitionRetention({
      config: productionConfig(),
      reader: hanging,
      retention: hanging,
      store: {
        putIfAbsent: () => new Promise(() => undefined),
        head: () => new Promise(() => undefined),
        get: () => new Promise(() => undefined),
      },
      target: 'production',
      env: {
        ACQUISITION_RETENTION: 'execute',
        ACQUISITION_RETENTION_EXECUTE: 'authorized',
        ACQUISITION_RETENTION_TARGET: 'production',
      },
      deadlineAt: Date.now() - 1,
    });
    expect(report.deletedIds).toEqual([]);
    expect(report.stopReason).toBe('execution_deadline');
    expect(report.stopped).toBe(false);
  });
});
