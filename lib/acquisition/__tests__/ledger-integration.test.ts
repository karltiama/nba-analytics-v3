import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InMemoryAcqArchiveStore } from '@/lib/acquisition/archive';
import { canonicalizeAcquisitionColdRecord, publishAcquisitionColdRecord, type AcqLedgerColdRecord } from '@/lib/acquisition/cold-ledger';
import { verifyColdAcquisition } from '@/lib/acquisition/cold-verify';
import {
  ACQ_LEDGER_LOOKUP_SQL,
  AcquisitionLedgerLookupError,
  lookupAcquisitionRequest,
} from '@/lib/acquisition/ledger-lookup';
import { archiveEnvelope } from '@/lib/acquisition/archive';
import { captureFetch } from '@/lib/acquisition/capture';
import { buildEnvelope, envelopeSha256 } from '@/lib/acquisition/envelope';

const HASH = 'cd'.repeat(32);

function pgRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    request_id: 'req-pg-1',
    pull_run_id: 'run-pg-1',
    parent_request_id: null,
    provider: 'balldontlie',
    league: 'nba',
    endpoint_family: 'games',
    endpoint_path: '/v1/games',
    scope_kind: 'date',
    scope_id: '2026-10-01',
    season: 2026,
    season_type_requested: null,
    page_index: 0,
    attempt: 1,
    controller_enqueued_at: null,
    request_started_at: '2026-10-01T18:00:00.123456Z',
    response_received_at: '2026-10-01T18:00:00.654321Z',
    body_completed_at: '2026-10-01T18:00:00.700000Z',
    http_status: 200,
    transport_error: null,
    body_sha256: HASH,
    body_bytes: '4096',
    envelope_sha256: HASH,
    s3_key: 'raw/source=balldontlie/league=nba/season=2026/entity=acq_games/obs_date=2026-10-01/scope=date/scope_id=2026-10-01/obs=20261001T180000000Z__run=run-pg-1__req=req-pg-1__p=0000.json.gz',
    archive_status: 'archived',
    archived_at: '2026-10-01T18:00:01.000001Z',
    archive_error: null,
    parse_ok: true,
    parse_error: null,
    collector_name: 'game-status',
    collector_version: 'test',
    created_at: '2026-10-01T18:00:00.500000Z',
    ...overrides,
  };
}

describe('acquisition ledger lookup adapter', () => {
  it('looks up one primary key and keeps microsecond text and bigint text', async () => {
    expect(ACQ_LEDGER_LOOKUP_SQL).toContain('WHERE request_id = $1');
    expect(ACQ_LEDGER_LOOKUP_SQL).toContain('body_bytes::text');
    expect(ACQ_LEDGER_LOOKUP_SQL).toContain('SS.US');
    expect(ACQ_LEDGER_LOOKUP_SQL).not.toContain('SELECT *');
    const calls: unknown[][] = [];
    const first = await lookupAcquisitionRequest(
      {
        async query(sql, params) {
          calls.push([sql, params]);
          return { rows: [pgRow()] };
        },
      },
      'req-pg-1'
    );
    const second = await lookupAcquisitionRequest(
      {
        async query() {
          return { rows: [pgRow()] };
        },
      },
      'req-pg-1'
    );
    expect(calls[0]?.[1]).toEqual(['req-pg-1']);
    expect(first?.body_bytes).toBe(4096);
    expect(first?.request_started_at).toBe('2026-10-01T18:00:00.123456Z');
    expect(first?.created_at).toBe('2026-10-01T18:00:00.500000Z');
    expect(first?.parse_ok).toBe(true);
    expect(first && canonicalizeAcquisitionColdRecord(first).sha256).toBe(
      second && canonicalizeAcquisitionColdRecord(second).sha256
    );
  });

  it('returns null for no row and throws when the query fails', async () => {
    await expect(
      lookupAcquisitionRequest(
        {
          async query() {
            return { rows: [] };
          },
        },
        'req-missing'
      )
    ).resolves.toBeNull();
    await expect(
      lookupAcquisitionRequest(
        {
          async query() {
            throw new Error('connection refused');
          },
        },
        'req-pg-1'
      )
    ).rejects.toBeInstanceOf(AcquisitionLedgerLookupError);
    await expect(
      lookupAcquisitionRequest(
        {
          async query() {
            return { rows: [pgRow(), pgRow()] };
          },
        },
        'req-pg-1'
      )
    ).rejects.toThrow(/more than one row/);
  });

  it('rejects a bigint that would not round-trip as a safe integer', async () => {
    await expect(
      lookupAcquisitionRequest(
        {
          async query() {
            return { rows: [pgRow({ body_bytes: '9007199254740993' })] };
          },
        },
        'req-pg-1'
      )
    ).rejects.toThrow(/body_bytes/);
  });
});

describe('cold verification while the hot row still exists', () => {
  it('compares the cold object and the provider object without a ledger delete', async () => {
    const store = new InMemoryAcqArchiveStore();
    const cap = await captureFetch({
      url: 'https://api.example.test/v1/games?dates[]=2026-10-01',
      fetchImpl: async () => new Response('{"data":[]}', { status: 200 }),
      now: () => new Date('2026-10-01T18:00:00.000Z'),
    });
    const env = buildEnvelope({
      collector: { name: 'unit-test', version: 'test-sha' },
      provider: 'balldontlie',
      league: 'nba',
      endpoint_family: 'games',
      capture: cap,
      page_index: 0,
      identity: { request_id: 'req-verify', pull_run_id: 'run-verify', attempt: 1 },
      scope: { kind: 'date', scope_id: '2026-10-01', season: 2026 },
    });
    const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date('2026-10-01T18:00:01.000Z') });
    if (archived.status !== 'ARCHIVED') throw new Error(archived.status);
    const record: AcqLedgerColdRecord = {
      schema_version: 'acq-ledger-cold.v1',
      request_id: 'req-verify',
      pull_run_id: 'run-verify',
      parent_request_id: null,
      provider: 'balldontlie',
      league: 'nba',
      endpoint_family: 'games',
      endpoint_path: env.request.path,
      scope_kind: 'date',
      scope_id: '2026-10-01',
      season: 2026,
      season_type_requested: null,
      page_index: 0,
      attempt: 1,
      controller_enqueued_at: null,
      request_started_at: env.times.request_started_at,
      response_received_at: env.times.response_received_at,
      body_completed_at: env.times.body_completed_at,
      http_status: 200,
      transport_error: null,
      parse_ok: false,
      parse_error: 'line missing',
      archive_status: 'archived',
      archive_error: null,
      s3_key: archived.key,
      body_sha256: env.response!.body_sha256,
      body_bytes: env.response!.body_bytes,
      envelope_sha256: envelopeSha256(env),
      archived_at: '2026-10-01T18:00:01.000000Z',
      created_at: '2026-10-01T18:00:00.500000Z',
      collector_name: 'unit-test',
      collector_version: 'test-sha',
    };
    const hot = new Map([[record.request_id, record]]);
    await publishAcquisitionColdRecord(store, record);
    const proof = await verifyColdAcquisition({
      store,
      expected: record,
      now: new Date('2026-11-30T18:00:00.000Z'),
    });
    expect(hot.has(record.request_id)).toBe(true);
    expect(proof.ok).toBe(true);
    expect(proof.reason).toBe('cold_replay_verified');
    expect(proof.metadataKey).toBe('ops-ledger/version=acq-ledger-cold.v1/request_id=req-verify.json.gz');
    expect(proof.providerKey).toBe(archived.key);
    expect(proof.envelopeSha256).toBe(record.envelope_sha256);
    expect(proof.bodySha256).toBe(record.body_sha256);
    expect(proof.metadataMatches).toBe(true);
    expect(proof.verifiedAt).toBe('2026-11-30T18:00:00.000Z');
    const stored = JSON.parse(
      (await import('node:zlib')).gunzipSync(store.objects.get(proof.metadataKey)!.body).toString('utf8')
    ) as { parse_ok: boolean; parse_error: string; created_at: string };
    expect(stored.parse_ok).toBe(false);
    expect(stored.parse_error).toBe('line missing');
    expect(stored.created_at).toBe(record.created_at);
  });

  it('inspects the S3 adapter contract without calling AWS', () => {
    const source = readFileSync(path.join(__dirname, '../s3-store.ts'), 'utf8');
    expect(source).toContain("IfNoneMatch: '*'");
    expect(source).not.toMatch(/DeleteObject|ListObjects/);
  });
});
