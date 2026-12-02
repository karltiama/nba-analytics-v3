import { describe, expect, it } from 'vitest';
import type { AcqLedgerColdRecord } from '@/lib/acquisition/cold-ledger';
import { runIsolatedAcquisitionRetention } from '@/lib/acquisition/retention-executor';
import {
  buildRetentionManifest,
  retentionManifestItem,
  RetentionManifestError,
  suspectedCredential,
} from '@/lib/acquisition/retention-manifest';
import { assertStorageItConfig, type StorageItConfig } from '@/lib/acquisition/storage-it';

const record = {
  transport_error: null,
  parse_error: 'line missing',
  archive_error: null,
  endpoint_path: '/v1/games',
} as AcqLedgerColdRecord;

describe('retention manifest', () => {
  it('blocks credential-shaped preserved text and keeps an ordinary parse error', () => {
    expect(suspectedCredential(record)).toBe(false);
    expect(suspectedCredential({ ...record, parse_error: 'password=hunter2' })).toBe(true);
    expect(suspectedCredential({ ...record, archive_error: 'postgres://user:secret@db.example/app' })).toBe(true);
  });

  it('refuses an empty batch and a batch over 25 before a database call', () => {
    const item = retentionManifestItem(
      {
        ...record,
        schema_version: 'acq-ledger-cold.v1',
        request_id: 'req-1',
        pull_run_id: 'run-1',
        parent_request_id: null,
        provider: 'balldontlie',
        league: 'nba',
        endpoint_family: 'games',
        scope_kind: 'date',
        scope_id: '2026-10-01',
        season: 2026,
        season_type_requested: null,
        page_index: 0,
        attempt: 1,
        controller_enqueued_at: null,
        request_started_at: '2026-10-01T18:00:00.000000Z',
        response_received_at: null,
        body_completed_at: null,
        http_status: null,
        body_sha256: null,
        body_bytes: null,
        envelope_sha256: 'ab'.repeat(32),
        s3_key: 'raw/source=balldontlie/entity=acq_games/x.json.gz',
        archive_status: 'archived',
        archived_at: '2026-10-01T18:00:02.000000Z',
        created_at: '2026-10-01T18:00:02.000000Z',
        collector_name: 'unit-test',
        collector_version: 'storage-it',
        parse_ok: true,
      },
      { ledgerSha256: 'cd'.repeat(32), coldKey: 'cold', coldSha256: 'ef'.repeat(32) }
    );
    expect(() => buildRetentionManifest([], new Date())).toThrow(RetentionManifestError);
    expect(() => buildRetentionManifest(Array.from({ length: 26 }, () => item), new Date())).toThrow(/batch_limit_exceeded/);
    const manifest = buildRetentionManifest([item], new Date('2026-11-30T19:00:00.000Z'));
    expect(manifest.scope).toBe('raw.acquisition_requests');
    expect(manifest.max_batch).toBe(25);
    expect(Date.parse(manifest.expires_at) - Date.parse(manifest.created_at)).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  it('refuses to run without the isolated opt-in flag', async () => {
    const previous = process.env.COURT_CONTEXT_STORAGE_IT;
    delete process.env.COURT_CONTEXT_STORAGE_IT;
    const config = {
      pgHost: '127.0.0.1',
      pgPort: 55432,
      pgDatabase: 'court_context_storage_it',
      pgUser: 'storage_it',
      pgPassword: 'local-owner-secret',
      pgIngestUser: 'court_context_ingest',
      pgIngestPassword: 'local-ingest-secret',
      pgRetentionUser: 'court_context_retention',
      pgRetentionPassword: 'local-retention-secret',
      s3Endpoint: 'http://127.0.0.1:9000',
      s3Bucket: 'court-context-storage-it',
      s3AccessKeyId: 'storageitkey',
      s3SecretAccessKey: 'storageitsecret',
      psqlBin: '/usr/bin/psql',
    } satisfies StorageItConfig;
    expect(() => assertStorageItConfig(config)).not.toThrow();
    await expect(
      runIsolatedAcquisitionRetention({
        config,
        reader: { async query() { throw new Error('query was called'); } },
        retention: { async query() { throw new Error('query was called'); } },
        store: { async putIfAbsent() { return 'created'; }, async head() { return null; }, async get() { return null; } },
      })
    ).rejects.toThrow(/not enabled/);
    if (previous == null) delete process.env.COURT_CONTEXT_STORAGE_IT;
    else process.env.COURT_CONTEXT_STORAGE_IT = previous;
  });

  it('blocks an incomplete stored row and rethrows a failed lookup', async () => {
    const previous = process.env.COURT_CONTEXT_STORAGE_IT;
    process.env.COURT_CONTEXT_STORAGE_IT = '1';
    const config = {
      pgHost: '127.0.0.1',
      pgPort: 55432,
      pgDatabase: 'court_context_storage_it',
      pgUser: 'storage_it',
      pgPassword: 'local-owner-secret',
      pgIngestUser: 'court_context_ingest',
      pgIngestPassword: 'local-ingest-secret',
      pgRetentionUser: 'court_context_retention',
      pgRetentionPassword: 'local-retention-secret',
      s3Endpoint: 'http://127.0.0.1:9000',
      s3Bucket: 'court-context-storage-it',
      s3AccessKeyId: 'storageitkey',
      s3SecretAccessKey: 'storageitsecret',
      psqlBin: '/usr/bin/psql',
    } satisfies StorageItConfig;
    const store = { async putIfAbsent() { return 'created' as const; }, async head() { return null; }, async get() { return null; } };
    const retention = { async query() { throw new Error('retention was called'); } };
    try {
      const blocked = await runIsolatedAcquisitionRetention({
        config,
        reader: {
          async query(sql: string) {
            if (sql.includes('to_char')) return { rows: [{ request_id: 'pending-1', envelope_sha256: null }] };
            return { rows: [{ request_id: 'pending-1', pinned_by_foreign_key: false, referenced_by_parent: false }] };
          },
        },
        retention,
        store,
        maxBatches: 1,
      });
      expect(blocked.blocked).toEqual([{ id: 'pending-1', reason: 'incomplete_metadata' }]);
      expect(blocked.deletedIds).toEqual([]);

      await expect(
        runIsolatedAcquisitionRetention({
          config,
          reader: {
            async query(sql: string) {
              if (sql.includes('FROM raw.acquisition_requests') && sql.includes('cursor_started_at')) {
                return {
                  rows: [{
                    request_id: 'req-1',
                    cursor_started_at: '1971-01-01T00:00:00.000000Z',
                    request_started_at: '1971-01-01T00:00:00.000Z',
                    pinned_by_foreign_key: false,
                    referenced_by_parent: false,
                  }],
                };
              }
              throw Object.assign(new Error('permission denied for table acquisition_requests'), { code: '42501' });
            },
          },
          retention,
          store,
          maxBatches: 1,
        })
      ).rejects.toThrow(/acquisition ledger lookup failed/);

      await expect(
        runIsolatedAcquisitionRetention({
          config,
          reader: {
            async query() {
              return { rows: [{ request_id: 'not a token', pinned_by_foreign_key: false, referenced_by_parent: false }] };
            },
          },
          retention,
          store,
          maxBatches: 1,
        })
      ).rejects.toThrow(/invalid request_id/);
    } finally {
      if (previous == null) delete process.env.COURT_CONTEXT_STORAGE_IT;
      else process.env.COURT_CONTEXT_STORAGE_IT = previous;
    }
  });
});
