import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync, type ZlibOptions } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { archiveEnvelope, InMemoryAcqArchiveStore, type AcqArchiveStore } from '@/lib/acquisition/archive';
import { captureFetch } from '@/lib/acquisition/capture';
import {
  ACQ_LEDGER_COLD_MAX_BYTES,
  ACQ_LEDGER_COLD_MAX_UNCOMPRESSED_BYTES,
  acquisitionColdKey,
  canonicalizeAcquisitionColdRecord,
  publishAcquisitionColdRecord,
  readAcquisitionColdRecord,
  type AcqLedgerColdRecord,
} from '@/lib/acquisition/cold-ledger';
import { buildEnvelope, envelopeSha256, type AcqEnvelopeV1 } from '@/lib/acquisition/envelope';
import { coldReplayEvidence, resolveAcquisitionReplay, type AcquisitionHotLedger } from '@/lib/acquisition/replay';

const SECRET = 'secret-token-should-not-archive';

function ledgerMap(rows: AcqLedgerColdRecord[]): AcquisitionHotLedger & { rows: Map<string, AcqLedgerColdRecord> } {
  const rowsById = new Map(rows.map((row) => [row.request_id, row]));
  return {
    rows: rowsById,
    async getByRequestId(requestId: string) {
      return rowsById.get(requestId) ?? null;
    },
  };
}

function watching(store: AcqArchiveStore): AcqArchiveStore & { gets: string[] } {
  const gets: string[] = [];
  return {
    gets,
    putIfAbsent: (input) => store.putIfAbsent(input),
    head: (key) => store.head(key),
    async get(key: string, options?: { maxBytes?: number }) {
      gets.push(key);
      return store.get(key, options);
    },
  };
}

async function archivedAttempt(): Promise<{ store: InMemoryAcqArchiveStore; env: AcqEnvelopeV1; record: AcqLedgerColdRecord }> {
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
    identity: { request_id: 'req-cold-1', pull_run_id: 'run-cold-1', attempt: 1 },
    scope: { kind: 'date', scope_id: '2026-10-01', season: 2026 },
  });
  const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date('2026-10-01T18:00:01.000Z') });
  if (archived.status !== 'ARCHIVED') throw new Error(archived.status);
  const record: AcqLedgerColdRecord = {
    schema_version: 'acq-ledger-cold.v1',
    request_id: env.identity.request_id,
    pull_run_id: env.identity.pull_run_id,
    parent_request_id: null,
    provider: env.provider,
    league: env.league,
    endpoint_family: env.endpoint_family,
    endpoint_path: env.request.path,
    scope_kind: env.scope.kind,
    scope_id: env.scope.scope_id,
    season: env.scope.season,
    season_type_requested: null,
    page_index: env.request.page_index,
    attempt: env.identity.attempt,
    controller_enqueued_at: null,
    request_started_at: env.times.request_started_at,
    response_received_at: env.times.response_received_at,
    body_completed_at: env.times.body_completed_at,
    http_status: env.response!.http_status,
    transport_error: null,
    parse_ok: true,
    parse_error: null,
    archive_status: 'archived',
    archive_error: null,
    s3_key: archived.key,
    body_sha256: env.response!.body_sha256,
    body_bytes: env.response!.body_bytes,
    envelope_sha256: envelopeSha256(env),
    archived_at: '2026-10-01T18:00:01.000Z',
    created_at: '2026-10-01T18:00:00.500Z',
    collector_name: env.collector.name,
    collector_version: env.collector.version,
  };
  return { store, env, record };
}

describe('cold acquisition ledger and replay', () => {
  it('serializes the authoritative ledger fields and drops a secret extra field', async () => {
    const { record } = await archivedAttempt();
    const withSecret = { ...record, authorization: SECRET } as AcqLedgerColdRecord;
    const canonical = canonicalizeAcquisitionColdRecord(withSecret);
    expect(canonical.canonical).not.toContain(SECRET);
    expect(canonical.record.parse_ok).toBe(true);
    expect(canonical.record.created_at).toBe(record.created_at);
    expect(canonical.record.archived_at).toBe(record.archived_at);
    expect(canonical.record.request_started_at).toBe(record.request_started_at);
  });

  it('uses one deterministic key for a request id', async () => {
    const { record } = await archivedAttempt();
    expect(acquisitionColdKey(record.request_id)).toBe(acquisitionColdKey(record.request_id));
    expect(acquisitionColdKey(record.request_id)).toBe(
      `ops-ledger/version=acq-ledger-cold.v1/request_id=${record.request_id}.json.gz`
    );
  });

  it('publishes once, accepts the same bytes again, and rejects a conflict', async () => {
    const { store, record } = await archivedAttempt();
    const providerKey = record.s3_key;
    const providerBytes = Buffer.from(store.objects.get(providerKey)!.body);
    const first = await publishAcquisitionColdRecord(store, record);
    expect(first.status).toBe('created');
    const second = await publishAcquisitionColdRecord(store, record);
    expect(second.status).toBe('identical');
    if (first.status !== 'created' || second.status !== 'identical') return;
    expect(first.sha256).toBe(second.sha256);
    const changed = await publishAcquisitionColdRecord(store, { ...record, parse_ok: false });
    expect(changed.status).toBe('conflict');
    const stored = await readAcquisitionColdRecord(store, record.request_id);
    expect(stored.status).toBe('ok');
    if (stored.status !== 'ok') return;
    expect(stored.record.parse_ok).toBe(true);
    expect(Buffer.from(store.objects.get(providerKey)!.body)).toEqual(providerBytes);
  });

  it('replays from the hot row, then from cold metadata after the row is gone', async () => {
    const { store, env, record } = await archivedAttempt();
    expect((await publishAcquisitionColdRecord(store, record)).status).toBe('created');
    const watched = watching(store);
    const ledger = ledgerMap([record]);
    const hot = await resolveAcquisitionReplay({ requestId: record.request_id, ledger, store: watched });
    expect(hot.status).toBe('ok');
    if (hot.status !== 'ok') return;
    expect(hot.source).toBe('hot');
    expect(watched.gets).toEqual([record.s3_key]);
    expect(coldReplayEvidence(hot).replayPreserved).toBe(false);

    ledger.rows.delete(record.request_id);
    watched.gets.length = 0;
    const cold = await resolveAcquisitionReplay({ requestId: record.request_id, ledger, store: watched });
    expect(cold.status).toBe('ok');
    if (cold.status !== 'ok') return;
    expect(cold.source).toBe('cold');
    expect(watched.gets).toEqual([acquisitionColdKey(record.request_id), record.s3_key]);
    expect(cold.record).toEqual(hot.record);
    expect(cold.envelope).toEqual(hot.envelope);
    expect(cold.record.parse_ok).toBe(true);
    expect(cold.record.created_at).toBe('2026-10-01T18:00:00.500Z');
    expect(cold.record.archived_at).toBe('2026-10-01T18:00:01.000Z');
    expect(cold.envelope.identity.request_id).toBe(env.identity.request_id);
    expect(coldReplayEvidence(cold)).toEqual({ replayPreserved: true, reason: 'cold_replay_verified' });
    expect(ledger.rows.size).toBe(0);
  });

  it('distinguishes a missing request, incomplete metadata, a bad checksum, and an unknown schema', async () => {
    const { store, record } = await archivedAttempt();
    const absent = await resolveAcquisitionReplay({
      requestId: record.request_id,
      ledger: ledgerMap([]),
      store,
    });
    expect(absent).toEqual({ status: 'not_found', source: 'none' });

    await store.putIfAbsent({
      key: acquisitionColdKey(record.request_id),
      body: Buffer.from('{}'),
      metadata: {},
      contentType: 'application/json',
      contentEncoding: 'identity',
    });
    const missing = await readAcquisitionColdRecord(store, record.request_id);
    expect(missing.status).toBe('missing_metadata');

    const published = new InMemoryAcqArchiveStore();
    await publishAcquisitionColdRecord(published, record);
    const key = acquisitionColdKey(record.request_id);
    const obj = published.objects.get(key)!;
    obj.body = Buffer.from(obj.body);
    obj.body[obj.body.length - 1] ^= 0xff;
    expect((await readAcquisitionColdRecord(published, record.request_id)).status).toBe('invalid_metadata');

    const other = new InMemoryAcqArchiveStore();
    const body = gzipSync(Buffer.from(JSON.stringify({ schema_version: 'acq-ledger-cold.v0', request_id: record.request_id })), { mtime: 0 } as ZlibOptions & { mtime: number });
    await other.putIfAbsent({
      key,
      body,
      metadata: { 'ledger-sha256': 'ab'.repeat(32), 'schema-version': 'acq-ledger-cold.v0' },
      contentType: 'application/json',
      contentEncoding: 'identity',
    });
    expect((await readAcquisitionColdRecord(other, record.request_id)).status).toBe('unsupported_schema');
  });

  it('reports a missing provider object and a corrupt provider body without substituting another object', async () => {
    const { record } = await archivedAttempt();
    const store = new InMemoryAcqArchiveStore();
    await publishAcquisitionColdRecord(store, { ...record, s3_key: 'raw/source=balldontlie/missing.json.gz' });
    const missing = await resolveAcquisitionReplay({
      requestId: record.request_id,
      ledger: ledgerMap([]),
      store,
    });
    expect(missing).toEqual({ status: 'missing_provider', source: 'cold' });

    const { store: providerStore, record: good } = await archivedAttempt();
    await publishAcquisitionColdRecord(providerStore, good);
    const obj = providerStore.objects.get(good.s3_key)!;
    obj.body = gunzipSync(obj.body).subarray(0, 8);
    const corrupt = await resolveAcquisitionReplay({
      requestId: good.request_id,
      ledger: ledgerMap([]),
      store: providerStore,
    });
    expect(corrupt).toEqual({ status: 'corrupt_provider', source: 'cold' });
  });

  it('does not delete the source row or write a provider object from the cold publisher', async () => {
    const source = readFileSync(path.join(__dirname, '../cold-ledger.ts'), 'utf8');
    const replay = readFileSync(path.join(__dirname, '../replay.ts'), 'utf8');
    expect(source).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(replay).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(source).not.toMatch(/S3Client|PutObject|ListObjects/);
    expect(replay).not.toMatch(/S3Client|ListObjects/);
    const { store, record } = await archivedAttempt();
    const before = store.objects.size;
    await publishAcquisitionColdRecord(store, record);
    expect(store.objects.size).toBe(before + 1);
    expect(store.objects.has(record.s3_key)).toBe(true);
  });

  it('refuses an oversized compressed cold object before gunzip', async () => {
    const store = new InMemoryAcqArchiveStore();
    const requestId = 'limit-compressed-0001';
    const key = acquisitionColdKey(requestId);
    store.objects.set(key, {
      body: Buffer.alloc(ACQ_LEDGER_COLD_MAX_BYTES + 1),
      metadata: { 'ledger-sha256': 'ab'.repeat(32) },
      contentType: 'application/json',
      contentEncoding: 'gzip',
    });
    expect((await readAcquisitionColdRecord(store, requestId)).status).toBe('invalid_metadata');
  });

  it('refuses a small gzip bomb and still reads a normal cold object', async () => {
    const bomb = new InMemoryAcqArchiveStore();
    const requestId = 'limit-bomb-0001';
    const key = acquisitionColdKey(requestId);
    const inflated = Buffer.alloc(ACQ_LEDGER_COLD_MAX_UNCOMPRESSED_BYTES + 64, 0x61);
    const body = gzipSync(inflated, { mtime: 0 } as ZlibOptions & { mtime: number });
    expect(body.length).toBeLessThan(ACQ_LEDGER_COLD_MAX_BYTES);
    bomb.objects.set(key, {
      body,
      metadata: { 'ledger-sha256': 'cd'.repeat(32) },
      contentType: 'application/json',
      contentEncoding: 'gzip',
    });
    expect((await readAcquisitionColdRecord(bomb, requestId)).status).toBe('invalid_metadata');

    const { store, record } = await archivedAttempt();
    expect((await publishAcquisitionColdRecord(store, record)).status).toBe('created');
    expect((await readAcquisitionColdRecord(store, record.request_id)).status).toBe('ok');
  });

  it('returns invalid_metadata for corrupt compressed bytes', async () => {
    const store = new InMemoryAcqArchiveStore();
    const requestId = 'limit-corrupt-0001';
    store.objects.set(acquisitionColdKey(requestId), {
      body: Buffer.from('this is not gzip'),
      metadata: { 'ledger-sha256': 'ef'.repeat(32) },
      contentType: 'application/json',
      contentEncoding: 'gzip',
    });
    expect((await readAcquisitionColdRecord(store, requestId)).status).toBe('invalid_metadata');
  });
});
