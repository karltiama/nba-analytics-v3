import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import type pg from 'pg';
import { archiveEnvelope } from '@/lib/acquisition/archive';
import { captureFetch } from '@/lib/acquisition/capture';
import { buildEnvelope } from '@/lib/acquisition/envelope';
import { acquisitionColdKey, canonicalizeAcquisitionColdRecord } from '@/lib/acquisition/cold-ledger';
import { lookupAcquisitionRequest } from '@/lib/acquisition/ledger-lookup';
import { createPgAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { ledgerRowFromEnvelope } from '@/lib/acquisition/ledger';
import { resolveAcquisitionReplay } from '@/lib/acquisition/replay';
import { runIsolatedAcquisitionRetention } from '@/lib/acquisition/retention-executor';
import {
  buildRetentionManifest,
  retentionManifestItem,
  type RetentionManifest,
} from '@/lib/acquisition/retention-manifest';
import { S3AcqArchiveStore } from '@/lib/acquisition/s3-store';
import {
  createStorageItPgClient,
  createStorageItS3Client,
  ensureStorageItBucket,
  ensureStorageItSchema,
  loadStorageItEnv,
  type StorageItConfig,
} from '@/lib/acquisition/storage-it';
import type { AcqLedgerColdRecord } from '@/lib/acquisition/cold-ledger';

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1';
const service = enabled ? describe : describe.skip;
const envFile =
  process.env.COURT_CONTEXT_STORAGE_IT_ENV ??
  path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
const repoRoot = path.resolve(__dirname, '../../..');

async function envelopeFor(requestId: string, started: string, body: string) {
  let tick = 0;
  const origin = Date.parse(started);
  const stamps = [origin, origin + 1000, origin + 1200].map((value) => new Date(value));
  const capture = await captureFetch({
    url: 'https://api.example.test/v1/games?date=2026-10-01',
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    now: () => stamps[Math.min(tick++, stamps.length - 1)]!,
  });
  return buildEnvelope({
    collector: { name: 'unit-test', version: 'storage-it' },
    provider: 'balldontlie',
    league: 'nba',
    endpoint_family: 'games',
    capture,
    page_index: 0,
    identity: { request_id: requestId, pull_run_id: `run-${requestId.slice(0, 8)}`, attempt: 1 },
    scope: { kind: 'date', scope_id: '2026-10-01', season: 2026 },
    controller_enqueued_at: null,
  });
}

service('restricted retention executor', () => {
  let config: StorageItConfig;
  let owner: pg.Client;
  let ingest: pg.Client;
  let retention: pg.Client;
  let s3: S3Client;
  let store: S3AcqArchiveStore;
  const saved = new Map<string, string | undefined>();

  beforeAll(async () => {
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE']) {
      saved.set(key, process.env[key]);
    }
    process.env.AWS_ACCESS_KEY_ID = 'BOGUSSTORAGEIT';
    process.env.AWS_SECRET_ACCESS_KEY = 'bogus-storage-it-secret';
    process.env.AWS_PROFILE = 'production';
    delete process.env.AWS_SESSION_TOKEN;
    config = loadStorageItEnv(envFile);
    await ensureStorageItSchema(config, repoRoot);
    await ensureStorageItBucket(config);
    owner = createStorageItPgClient(config);
    ingest = createStorageItPgClient(config, 'ingest');
    retention = createStorageItPgClient(config, 'retention');
    await owner.connect();
    await ingest.connect();
    await retention.connect();
    s3 = createStorageItS3Client(config);
    store = new S3AcqArchiveStore({ bucket: config.s3Bucket, client: s3 });
  }, 60_000);

  afterAll(async () => {
    await owner?.end();
    await ingest?.end();
    await retention?.end();
    s3?.destroy();
    for (const [key, value] of saved) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function seed(started = '2026-10-01T18:00:00.123456Z', body = '{"score":1}'): Promise<{ id: string; record: AcqLedgerColdRecord; manifest: RetentionManifest }> {
    const id = `ret-${randomUUID()}`;
    const env = await envelopeFor(id, started, body);
    const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date(started) });
    if (archived.status === 'ARCHIVE_FAILED') throw new Error(`${archived.status} ${archived.reason} ${archived.error}`);
    if (archived.status !== 'ARCHIVED') throw new Error(archived.status);
    const writer = createPgAcqLedgerWriter(owner);
    const row = ledgerRowFromEnvelope(env, archived);
    row.request_started_at = started;
    await writer.insertRow(row);
    await writer.recordParseResult(id, true, null);
    const record = await lookupAcquisitionRequest(owner, id);
    if (!record) throw new Error('seed lookup failed');
    const canonical = canonicalizeAcquisitionColdRecord(record);
    const manifest = buildRetentionManifest([
      retentionManifestItem(record, {
        ledgerSha256: canonical.sha256,
        coldKey: acquisitionColdKey(id),
        coldSha256: canonical.sha256,
      }),
    ], new Date());
    return { id, record, manifest };
  }

  async function expire(client: pg.Client, manifest: RetentionManifest) {
    await client.query('BEGIN');
    try {
      const result = await client.query('SELECT raw.expire_acquisition_requests($1::jsonb) AS result', [JSON.stringify(manifest)]);
      await client.query('COMMIT');
      return result.rows[0]?.result as { deleted: string[]; count: number };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }

  it('keeps ordinary delete, public execution, and forged shortcuts refused', async () => {
    const original = readFileSync(path.join(repoRoot, 'db/schemas/MIGRATION_acquisition_requests.sql'), 'utf8');
    expect(original).not.toContain('court_context_retention_definer');
    expect(original).toContain('raw.acquisition_requests is append-only (delete of %)');
    const { id, manifest } = await seed();
    await expect(ingest.query('DELETE FROM raw.acquisition_requests WHERE request_id = $1', [id])).rejects.toMatchObject({ code: '42501' });
    await expect(owner.query('DELETE FROM raw.acquisition_requests WHERE request_id = $1', [id])).rejects.toThrow(/append-only/);
    await owner.query('BEGIN');
    await expect(owner.query('TRUNCATE raw.acquisition_requests')).rejects.toThrow(/append-only|foreign key constraint/);
    await owner.query('ROLLBACK');
    await owner.query('BEGIN');
    await expect(owner.query('TRUNCATE raw.acquisition_requests CASCADE')).rejects.toThrow(/append-only/);
    await owner.query('ROLLBACK');
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('storage_it.authorized', '1', true)`);
    await expect(owner.query('DELETE FROM raw.acquisition_requests WHERE request_id = $1', [id])).rejects.toThrow(/append-only/);
    await owner.query('ROLLBACK');
    await expect(ingest.query('SELECT raw.expire_acquisition_requests($1::jsonb)', [JSON.stringify(manifest)])).rejects.toMatchObject({ code: '42501' });
    await expect(owner.query('SET ROLE anon')).resolves.toBeTruthy();
    await expect(owner.query('SELECT raw.expire_acquisition_requests($1::jsonb)', ['{}'])).rejects.toMatchObject({ code: '42501' });
    await owner.query('RESET ROLE');
    await expect(owner.query('SET ROLE authenticated')).resolves.toBeTruthy();
    await expect(owner.query('SELECT raw.expire_acquisition_requests($1::jsonb)', ['{}'])).rejects.toMatchObject({ code: '42501' });
    await owner.query('RESET ROLE');
    await expect(retention.query('SET ROLE court_context_retention_definer')).rejects.toMatchObject({ code: '42501' });
    const forged = { ...manifest, items: [{ ...manifest.items[0], envelope_sha256: 'cd'.repeat(32) }] };
    await expect(expire(retention, forged as RetentionManifest)).rejects.toThrow(/candidate_changed/);
    expect(await lookupAcquisitionRequest(owner, id)).not.toBeNull();
    const privileges = await owner.query<{ privilege_type: string }>(
      `SELECT privilege_type FROM information_schema.role_table_grants
       WHERE grantee = 'court_context_retention' AND table_name = 'acquisition_requests'`
    );
    expect(privileges.rows).toEqual([]);
    const ownerRow = await owner.query<{ owner: string; definer: boolean }>(
      `SELECT pg_get_userbyid(proowner) AS owner, prosecdef AS definer
       FROM pg_proc
       WHERE proname = 'expire_acquisition_requests'`
    );
    expect(ownerRow.rows[0]).toMatchObject({ owner: 'court_context_retention_definer', definer: true });
    const source = await owner.query<{ src: string }>(`SELECT pg_get_functiondef('raw.expire_acquisition_requests(jsonb)'::regprocedure) AS src`);
    expect(source.rows[0]?.src).toContain('DELETE FROM raw.acquisition_requests');
    expect(source.rows[0]?.src).not.toMatch(/DELETE FROM display\./);
    expect(source.rows[0]?.src).toContain('search_path');
  });

  it('refuses stale, substituted, oversized, recent, pinned, parent, and changed claims', async () => {
    const recent = await seed('2026-11-28T18:00:00.000000Z', '{"score":9}');
    await expect(expire(retention, recent.manifest)).rejects.toThrow(/retention_window/);
    const { id, manifest } = await seed();
    const expired = { ...manifest, expires_at: new Date(Date.now() - 60_000).toISOString() };
    await expect(expire(retention, expired)).rejects.toThrow(/manifest_expired/);
    const substituted = {
      ...manifest,
      items: [{ ...manifest.items[0], envelope_sha256: 'cd'.repeat(32) }],
    };
    await expect(expire(retention, substituted)).rejects.toThrow(/candidate_changed/);
    const unknown = {
      ...manifest,
      items: [{ ...manifest.items[0], request_id: `missing-${randomUUID()}` }],
    };
    await expect(expire(retention, unknown)).rejects.toThrow(/candidate_changed|manifest_rejected/);
    const oversized = {
      ...manifest,
      items: Array.from({ length: 26 }, () => manifest.items[0]),
    };
    await expect(expire(retention, oversized)).rejects.toThrow(/batch_limit_exceeded|manifest_rejected/);
    const otherScope = { ...manifest, scope: 'display.scoreboard_games' };
    await expect(expire(retention, otherScope as RetentionManifest)).rejects.toThrow(/manifest_rejected/);
    await owner.query(
      `INSERT INTO display.scoreboard_games (
         game_id, season, season_type, season_type_source, et_date,
         home_team_id, visitor_team_id, lifecycle, games_request_id,
         first_observed_at, last_observed_at, last_changed_at, polling_state
       ) VALUES (
         $1, 2026, 'regular', 'request_season_type', '2026-10-01',
         'home', 'away', 'final', $2,
         '2026-10-01T18:00:00Z', '2026-10-01T18:00:00Z', '2026-10-01T18:00:00Z', 'complete'
       )`,
      [`game-${id}`, id]
    );
    await expect(expire(retention, manifest)).rejects.toThrow(/foreign_key_reference/);
    await owner.query('DELETE FROM display.scoreboard_games WHERE game_id = $1', [`game-${id}`]);
    const childId = `child-${randomUUID()}`;
    await owner.query(
      `INSERT INTO raw.acquisition_requests (
         request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
         scope_kind, scope_id, page_index, attempt, request_started_at, transport_error,
         archive_status, collector_name, collector_version, parent_request_id
       ) VALUES (
         $1, 'run-child', 'balldontlie', 'nba', 'games', '/v1/games',
         'date', '2026-10-01', 0, 1, '2026-10-01T19:00:00Z', 'synthetic',
         'pending', 'unit-test', 'storage-it', $2
       )`,
      [childId, id]
    );
    await expect(expire(retention, manifest)).rejects.toThrow(/parent_reference/);
    await expect(
      owner.query(
        `INSERT INTO raw.acquisition_requests (
           request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
           scope_kind, scope_id, page_index, attempt, request_started_at, transport_error,
           archive_status, collector_name, collector_version, parent_request_id
         ) VALUES (
           $1, 'run-missing', 'balldontlie', 'nba', 'games', '/v1/games',
           'date', '2026-10-01', 0, 1, '2026-10-01T19:00:00Z', 'synthetic',
           'pending', 'unit-test', 'storage-it', 'missing-parent'
         )`,
        [`orphan-${randomUUID()}`]
      )
    ).rejects.toThrow(/foreign key/);
    const changed = await seed('2026-10-01T18:10:00.123456Z', '{"score":11}');
    await owner.query('UPDATE raw.acquisition_requests SET parse_ok = false, parse_error = $2 WHERE request_id = $1', [changed.id, 'changed']);
    await expect(expire(retention, changed.manifest)).rejects.toThrow(/incomplete_metadata|candidate_changed/);
    expect(await lookupAcquisitionRequest(owner, id)).not.toBeNull();
    expect(await lookupAcquisitionRequest(owner, recent.id)).not.toBeNull();
    expect((await lookupAcquisitionRequest(owner, changed.id))?.parse_ok).toBe(false);
  });

  it('blocks a concurrent child or display pin and keeps a failed batch intact', async () => {
    const parent = await seed('2026-10-02T18:00:00.123456Z', '{"score":2}');
    const pinned = await seed('2026-10-02T18:00:01.123456Z', '{"score":12}');
    const edited = await seed('2026-10-02T18:00:02.123456Z', '{"score":13}');
    const other = createStorageItPgClient(config);
    const writer = createStorageItPgClient(config);
    await other.connect();
    await writer.connect();
    try {
      const otherPid = await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await owner.query('BEGIN');
      await owner.query('SELECT request_id FROM raw.acquisition_requests WHERE request_id = $1 FOR UPDATE', [parent.id]);
      const childId = `race-${randomUUID()}`;
      const childInsert = other.query(
        `INSERT INTO raw.acquisition_requests (
           request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
           scope_kind, scope_id, page_index, attempt, request_started_at, transport_error,
           archive_status, collector_name, collector_version, parent_request_id
         ) VALUES (
           $1, 'run-race', 'balldontlie', 'nba', 'games', '/v1/games',
           'date', '2026-10-02', 0, 1, '2026-10-02T19:00:00Z', 'synthetic',
           'pending', 'unit-test', 'storage-it', $2
         )`,
        [childId, parent.id]
      );
      const unrelatedId = `live-${randomUUID()}`;
      await writer.query(
        `INSERT INTO raw.acquisition_requests (
           request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
           scope_kind, scope_id, page_index, attempt, request_started_at, transport_error,
           archive_status, collector_name, collector_version
         ) VALUES (
           $1, 'run-live', 'balldontlie', 'nba', 'games', '/v1/games',
           'date', '2026-10-02', 0, 1, '2026-10-02T19:00:00Z', 'synthetic',
           'pending', 'unit-test', 'storage-it'
         )`,
        [unrelatedId]
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      const childWait = await owner.query<{ wait_event_type: string | null }>(
        'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
        [otherPid.rows[0]?.pid]
      );
      expect(childWait.rows[0]?.wait_event_type).toBe('Lock');
      await owner.query('SET LOCAL ROLE court_context_retention');
      await owner.query('SELECT raw.expire_acquisition_requests($1::jsonb)', [JSON.stringify(parent.manifest)]);
      await owner.query('COMMIT');
      await expect(childInsert).rejects.toThrow(/foreign key/);
      expect(await lookupAcquisitionRequest(owner, parent.id)).toBeNull();
      const childLeft = await owner.query('SELECT 1 FROM raw.acquisition_requests WHERE request_id = $1', [childId]);
      expect(childLeft.rowCount).toBe(0);
      const live = await owner.query('SELECT 1 FROM raw.acquisition_requests WHERE request_id = $1', [unrelatedId]);
      expect(live.rowCount).toBe(1);

      const displayPid = await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await owner.query('BEGIN');
      await owner.query('SELECT request_id FROM raw.acquisition_requests WHERE request_id = $1 FOR UPDATE', [pinned.id]);
      const gameId = `game-${pinned.id}`;
      const displayInsert = other.query(
        `INSERT INTO display.scoreboard_games (
           game_id, season, season_type, season_type_source, et_date,
           home_team_id, visitor_team_id, lifecycle, games_request_id,
           first_observed_at, last_observed_at, last_changed_at, polling_state
         ) VALUES (
           $1, 2026, 'regular', 'request_season_type', '2026-10-02',
           'home', 'away', 'final', $2,
           '2026-10-02T18:00:00Z', '2026-10-02T18:00:00Z', '2026-10-02T18:00:00Z', 'complete'
         )`,
        [gameId, pinned.id]
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      const displayWait = await owner.query<{ wait_event_type: string | null }>(
        'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
        [displayPid.rows[0]?.pid]
      );
      expect(displayWait.rows[0]?.wait_event_type).toBe('Lock');
      await owner.query('SET LOCAL ROLE court_context_retention');
      await owner.query('SELECT raw.expire_acquisition_requests($1::jsonb)', [JSON.stringify(pinned.manifest)]);
      await owner.query('COMMIT');
      await expect(displayInsert).rejects.toThrow(/foreign key/);
      expect(await lookupAcquisitionRequest(owner, pinned.id)).toBeNull();
      const gameLeft = await owner.query('SELECT 1 FROM display.scoreboard_games WHERE game_id = $1', [gameId]);
      expect(gameLeft.rowCount).toBe(0);

      await owner.query('BEGIN');
      await owner.query('SELECT request_id FROM raw.acquisition_requests WHERE request_id = $1 FOR UPDATE', [edited.id]);
      const update = other.query(
        'UPDATE raw.acquisition_requests SET parse_ok = false, parse_error = $2 WHERE request_id = $1',
        [edited.id, 'changed-while-locked']
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      const updateWait = await writer.query<{ wait_event_type: string | null }>(
        'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
        [displayPid.rows[0]?.pid]
      );
      expect(updateWait.rows[0]?.wait_event_type).toBe('Lock');
      await owner.query('ROLLBACK');
      await update;
      await expect(expire(retention, edited.manifest)).rejects.toThrow(/incomplete_metadata|candidate_changed/);
      expect((await lookupAcquisitionRequest(owner, edited.id))?.parse_ok).toBe(false);
    } finally {
      await owner.query('ROLLBACK').catch(() => undefined);
      await other.end();
      await writer.end();
    }

    const intact = await seed('2026-10-03T18:00:00.123456Z', '{"score":3}');
    const extra = await seed('2026-10-03T18:00:00.223456Z', '{"score":4}');
    const mixed = buildRetentionManifest([intact.manifest.items[0]!, { ...extra.manifest.items[0]!, request_id: `gone-${randomUUID()}` }], new Date());
    await expect(expire(retention, mixed)).rejects.toThrow(/candidate_changed/);
    expect(await lookupAcquisitionRequest(owner, intact.id)).not.toBeNull();
    expect(await lookupAcquisitionRequest(owner, extra.id)).not.toBeNull();
  }, 30_000);

  it('lets one of two overlapping runners commit and replays the deleted rows from cold storage', async () => {
    const first = await seed('2026-10-04T18:00:00.123456Z', '{"score":5}');
    const second = await seed('2026-10-04T18:00:00.223456Z', '{"score":6}');
    const third = await seed('2026-10-04T18:00:00.323456Z', '{"score":7}');
    const left = buildRetentionManifest([first.manifest.items[0]!, second.manifest.items[0]!], new Date());
    const right = buildRetentionManifest([second.manifest.items[0]!, third.manifest.items[0]!], new Date());
    const other = createStorageItPgClient(config, 'retention');
    await other.connect();
    const results = await Promise.allSettled([expire(retention, left), expire(other, right)]);
    await other.end();
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    const gone: string[] = [];
    const remaining = [];
    for (const id of [first.id, second.id, third.id]) {
      const row = await lookupAcquisitionRequest(owner, id);
      if (row) remaining.push(id);
      else gone.push(id);
    }
    expect(gone).toContain(second.id);
    expect(remaining.length).toBe(1);
    expect(new Set([...gone, ...remaining]).size).toBe(3);

    const fresh = await seed('2026-10-05T18:00:00.123456Z', '{"score":8}');
    const secret = await seed('2026-10-05T18:00:00.223456Z', '{"score":9}');
    await owner.query('UPDATE raw.acquisition_requests SET parse_error = $2 WHERE request_id = $1', [secret.id, 'password=hunter2']);
    const report = await runIsolatedAcquisitionRetention({
      config,
      reader: owner,
      retention,
      store,
      onlyIds: [fresh.id, secret.id],
      maxBatches: 1,
    });
    expect(report.deletedIds).toEqual([fresh.id]);
    expect(report.blocked.some((row) => row.id === secret.id && row.reason === 'manual_review_suspected_credential')).toBe(true);
    expect(report.stopped).toBe(false);
    expect(report.replayed[0]?.ledgerSha256).toBe(canonicalizeAcquisitionColdRecord(fresh.record).sha256);
    const replay = await resolveAcquisitionReplay({
      requestId: fresh.id,
      ledger: { getByRequestId: (requestId) => lookupAcquisitionRequest(owner, requestId) },
      store,
    });
    expect(replay.status).toBe('ok');
    if (replay.status === 'ok') {
      expect(replay.source).toBe('cold');
      expect(replay.envelope.response?.body).toContain('score');
      expect(replay.record.envelope_sha256).toBe(fresh.record.envelope_sha256);
      expect(replay.record.body_sha256).toBe(fresh.record.body_sha256);
    }
    const provider = await store.get(fresh.record.s3_key);
    expect(provider?.body.length).toBeGreaterThan(0);

    const sizes = await owner.query<{ database_bytes: string; heap_bytes: string; index_bytes: string; live: string; dead: string }>(
      `SELECT pg_database_size(current_database())::text AS database_bytes,
              pg_relation_size('raw.acquisition_requests')::text AS heap_bytes,
              pg_indexes_size('raw.acquisition_requests')::text AS index_bytes,
              n_live_tup::text AS live,
              n_dead_tup::text AS dead
       FROM pg_stat_user_tables
       WHERE relid = 'raw.acquisition_requests'::regclass`
    );
    console.log(`storage-it-sizes ${JSON.stringify(sizes.rows[0])}`);
    expect(Number(sizes.rows[0]?.database_bytes)).toBeGreaterThan(0);

    const doomed = await seed('2026-10-06T18:00:00.123456Z', '{"score":10}');
    const held = await seed('2026-10-06T18:00:01.123456Z', '{"score":14}');
    const stopped = await runIsolatedAcquisitionRetention({
      config,
      reader: owner,
      retention,
      store,
      onlyIds: [doomed.id, held.id],
      maxBatches: 2,
      batchSize: 1,
      beforeColdReplay: async (ids) => {
        await s3.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: acquisitionColdKey(ids[0]!) }));
      },
    });
    expect(stopped.stopped).toBe(true);
    expect(stopped.batches).toBe(1);
    expect(stopped.deletedIds).toHaveLength(1);
    expect(await lookupAcquisitionRequest(owner, stopped.deletedIds[0]!)).toBeNull();
    const survivor = stopped.deletedIds[0] === doomed.id ? held.id : doomed.id;
    expect(await lookupAcquisitionRequest(owner, survivor)).not.toBeNull();
  }, 60_000);

  it('deletes an eligible row behind a fully blocked oldest page and keeps those rows', async () => {
    const now = new Date();
    const blocked: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const id = `blocked-${i}-${randomUUID()}`;
      blocked.push(id);
      await owner.query(
        `INSERT INTO raw.acquisition_requests (
           request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
           scope_kind, scope_id, page_index, attempt, request_started_at, transport_error,
           archive_status, collector_name, collector_version
         ) VALUES (
           $1, 'run-blocked', 'balldontlie', 'nba', 'games', '/v1/games',
           'date', '1971-01-01', 0, 1, $2, 'synthetic',
           'pending', 'unit-test', 'storage-it'
         )`,
        [id, new Date(Date.parse('1971-01-01T00:00:00.000Z') + i * 1000).toISOString()]
      );
    }
    const eligible = await seed('1971-01-01T00:00:30.000Z', '{"score":71}');
    const report = await runIsolatedAcquisitionRetention({
      config,
      reader: owner,
      retention,
      store,
      now,
      maxBatches: 1,
    });
    expect(report.deletedIds).toContain(eligible.id);
    expect(report.deletedIds.length).toBeLessThanOrEqual(25);
    expect(report.stopped).toBe(false);
    expect(report.replayed.some((row) => row.id === eligible.id)).toBe(true);
    const again = await runIsolatedAcquisitionRetention({
      config,
      reader: owner,
      retention,
      store,
      now,
      maxBatches: 1,
    });
    expect(again.deletedIds).not.toContain(eligible.id);
    expect(again.blocked.filter((row) => blocked.includes(row.id)).length).toBe(25);
    const remaining = await owner.query<{ request_id: string }>(
      'SELECT request_id FROM raw.acquisition_requests WHERE request_id = ANY($1::text[])',
      [blocked]
    );
    expect(remaining.rows.map((row) => row.request_id).sort()).toEqual([...blocked].sort());
  }, 60_000);
});
