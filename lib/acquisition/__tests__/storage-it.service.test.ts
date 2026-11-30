import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import type pg from 'pg';
import { archiveEnvelope, readArchivedEnvelope } from '@/lib/acquisition/archive';
import { captureFetch } from '@/lib/acquisition/capture';
import {
  canonicalizeAcquisitionColdRecord,
  publishAcquisitionColdRecord,
  readAcquisitionColdRecord,
  type AcqLedgerColdRecord,
} from '@/lib/acquisition/cold-ledger';
import { verifyColdAcquisition } from '@/lib/acquisition/cold-verify';
import { ACQ_LEDGER_COLUMNS } from '@/lib/acquisition/ledger-pg';
import { createPgAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { ledgerRowFromEnvelope } from '@/lib/acquisition/ledger';
import { AcquisitionLedgerLookupError, ACQ_LEDGER_LOOKUP_SQL, lookupAcquisitionRequest } from '@/lib/acquisition/ledger-lookup';
import { buildEnvelope } from '@/lib/acquisition/envelope';
import { resolveAcquisitionReplay } from '@/lib/acquisition/replay';
import {
  ACQUISITION_DRY_RUN_SELECT_SQL,
  authorizeAcquisitionDeletion,
  classifyAcquisitionRequest,
  verifyAcquisitionContent,
  type AcquisitionRetentionCandidate,
} from '@/lib/acquisition/retention-dry-run';
import { S3AcqArchiveStore } from '@/lib/acquisition/s3-store';
import {
  createStorageItPgClient,
  createStorageItS3Client,
  ensureStorageItBucket,
  ensureStorageItSchema,
  loadStorageItEnv,
  type StorageItConfig,
} from '@/lib/acquisition/storage-it';

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1';
const service = enabled ? describe : describe.skip;
const envFile =
  process.env.COURT_CONTEXT_STORAGE_IT_ENV ??
  path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
const repoRoot = path.resolve(__dirname, '../../..');
const HASH = 'ab'.repeat(32);

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function syntheticEnvelope(input: { requestId: string; started: string; body: string; parent?: string | null }) {
  let tick = 0;
  const origin = Date.parse(input.started);
  const stamps = [origin, origin + 1000, origin + 1200].map((value) => new Date(value));
  const capture = await captureFetch({
    url: 'https://api.example.test/v1/games?date=2026-10-01',
    fetchImpl: async () => new Response(input.body, { status: 200, headers: { 'content-type': 'application/json' } }),
    now: () => stamps[Math.min(tick++, stamps.length - 1)]!,
  });
  return buildEnvelope({
    collector: { name: 'unit-test', version: 'storage-it' },
    provider: 'balldontlie',
    league: 'nba',
    endpoint_family: 'games',
    capture,
    page_index: 0,
    identity: {
      request_id: input.requestId,
      pull_run_id: `run-${input.requestId.slice(0, 8)}`,
      attempt: 1,
      parent_request_id: input.parent ?? null,
    },
    scope: { kind: 'date', scope_id: '2026-10-01', season: 2026 },
    controller_enqueued_at: null,
  });
}

service('isolated storage services', () => {
  let config: StorageItConfig;
  let owner: pg.Client;
  let ingest: pg.Client;
  let s3: S3Client;
  let store: S3AcqArchiveStore;
  let listCalls = 0;
  const savedEnv = new Map<string, string | undefined>();

  beforeAll(async () => {
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'SUPABASE_DB_URL']) {
      savedEnv.set(key, process.env[key]);
    }
    process.env.AWS_ACCESS_KEY_ID = 'BOGUSSTORAGEIT';
    process.env.AWS_SECRET_ACCESS_KEY = 'bogus-storage-it-secret';
    process.env.AWS_PROFILE = 'production';
    delete process.env.AWS_SESSION_TOKEN;
    process.env.SUPABASE_DB_URL = 'postgres://user:secret@aws-1-us-east-2.pooler.supabase.com:6543/postgres';

    config = loadStorageItEnv(envFile);
    await ensureStorageItSchema(config, repoRoot);
    await ensureStorageItBucket(config);
    owner = createStorageItPgClient(config);
    ingest = createStorageItPgClient(config, 'ingest');
    await owner.connect();
    await ingest.connect();
    s3 = createStorageItS3Client(config);
    s3.middlewareStack.add(
      (next, context) => async (args) => {
        if (String(context.commandName ?? '').toLowerCase().includes('list')) listCalls += 1;
        return next(args);
      },
      { step: 'initialize', name: 'rejectStorageItList' }
    );
    store = new S3AcqArchiveStore({ bucket: config.s3Bucket, client: s3 });
  }, 60_000);

  afterAll(async () => {
    await owner?.end();
    await ingest?.end();
    s3?.destroy();
    for (const [key, value] of savedEnv) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe('postgresql', () => {
    it('is PostgreSQL 17 on the isolated database', async () => {
      const identity = await owner.query<{ version: string; database: string; addr: string; port: number; listen: string }>(
        `SELECT current_setting('server_version') AS version,
                current_database() AS database,
                host(inet_server_addr()) AS addr,
                inet_server_port() AS port,
                current_setting('listen_addresses') AS listen`
      );
      expect(identity.rows[0]).toMatchObject({
        database: 'court_context_storage_it',
        addr: '127.0.0.1',
        port: 55432,
        listen: '127.0.0.1',
      });
      expect(identity.rows[0]?.version.startsWith('17.')).toBe(true);
    });

    it('round-trips a synthetic row through lookupAcquisitionRequest', async () => {
      const requestId = `pg-${randomUUID()}`;
      const env = await syntheticEnvelope({
        requestId,
        started: '2026-10-01T18:00:00.123Z',
        body: '{"games":[]}',
      });
      const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date('2026-10-01T18:00:02.000Z') });
      expect(archived.status).toBe('ARCHIVED');
      const writer = createPgAcqLedgerWriter(owner);
      const row = ledgerRowFromEnvelope(env, archived);
      row.request_started_at = '2026-10-01T18:00:00.123456Z';
      await writer.insertRow(row);
      await writer.recordParseResult(requestId, false, 'line missing');
      const found = await lookupAcquisitionRequest(owner, requestId);
      expect(found?.request_id).toBe(requestId);
      expect(found?.request_started_at).toBe('2026-10-01T18:00:00.123456Z');
      expect(found?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      expect(found?.body_bytes).toBe(Buffer.byteLength('{"games":[]}'));
      expect(found?.parse_ok).toBe(false);
      expect(found?.parse_error).toBe('line missing');
      expect(found?.season_type_requested).toBeNull();
      expect(found?.parent_request_id).toBeNull();
      const again = await lookupAcquisitionRequest(owner, requestId);
      expect(canonicalizeAcquisitionColdRecord(found!).sha256).toBe(canonicalizeAcquisitionColdRecord(again!).sha256);
      expect(canonicalizeAcquisitionColdRecord(found!).canonical).toBe(canonicalizeAcquisitionColdRecord(again!).canonical);
    });

    it('uses the primary key when sequential scans are disabled', async () => {
      const requestId = `plan-${randomUUID()}`;
      await owner.query(
        `INSERT INTO raw.acquisition_requests (
           request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
           scope_kind, scope_id, page_index, attempt, request_started_at, transport_error,
           archive_status, collector_name, collector_version
         ) VALUES (
           $1, 'run-plan', 'balldontlie', 'nba', 'games', '/v1/games',
           'date', '2026-10-01', 0, 1, $2::timestamptz, 'synthetic',
           'pending', 'unit-test', 'storage-it'
         )`,
        [requestId, '2026-10-01T18:00:00.000001Z']
      );
      const index = await owner.query<{ ok: boolean }>(
        `SELECT indisvalid AND indisready AS ok
         FROM pg_index
         WHERE indexrelid = 'raw.acquisition_requests_pkey'::regclass`
      );
      expect(index.rows[0]?.ok).toBe(true);
      await owner.query('BEGIN');
      try {
        await owner.query('SET LOCAL enable_seqscan = off');
        const explained = await owner.query<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) ${ACQ_LEDGER_LOOKUP_SQL}`, [requestId]);
        const plan = JSON.stringify(explained.rows[0]?.['QUERY PLAN'] ?? explained.rows);
        expect(plan).toMatch(/Index (?:Only )?Scan|Bitmap Index Scan/);
        expect(plan).toContain('acquisition_requests_pkey');
      } finally {
        await owner.query('ROLLBACK');
      }
      const open = await owner.query<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) ${ACQ_LEDGER_LOOKUP_SQL}`, [requestId]);
      const openPlan = JSON.stringify(open.rows[0]?.['QUERY PLAN'] ?? open.rows);
      expect(openPlan).toMatch(/Seq Scan|Index (?:Only )?Scan|Bitmap Index Scan/);
    });

    it('rejects an unsafe bigint and returns null for a missing id', async () => {
      const requestId = `big-${randomUUID()}`;
      const key = `raw/source=balldontlie/league=nba/season=2026/entity=acq_games/scope_id=${requestId}.json.gz`;
      await owner.query(
        `INSERT INTO raw.acquisition_requests (
           request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
           scope_kind, scope_id, page_index, attempt, request_started_at,
           http_status, body_sha256, body_bytes, response_received_at, body_completed_at,
           s3_key, archive_status, envelope_sha256, archived_at, collector_name, collector_version
         ) VALUES (
           $1, 'run-big', 'balldontlie', 'nba', 'games', '/v1/games',
           'date', '2026-10-01', 0, 1, '2026-10-01T18:00:00Z'::timestamptz,
           200, $2, '9007199254740993'::bigint, '2026-10-01T18:00:01Z'::timestamptz, '2026-10-01T18:00:01Z'::timestamptz,
           $3, 'archived', $2, '2026-10-01T18:00:02Z'::timestamptz, 'unit-test', 'storage-it'
         )`,
        [requestId, HASH, key]
      );
      await expect(lookupAcquisitionRequest(owner, requestId)).rejects.toBeInstanceOf(AcquisitionLedgerLookupError);
      expect(await lookupAcquisitionRequest(owner, `missing-${randomUUID()}`)).toBeNull();
    });

    it('throws when the query fails instead of returning null', async () => {
      await owner.query('BEGIN');
      let thrown: unknown;
      try {
        await owner.query('SET LOCAL ROLE storage_it_noread');
        thrown = await lookupAcquisitionRequest(owner, `missing-${randomUUID()}`).then(
          (row) => new Error(row == null ? 'lookup returned null' : 'lookup returned a row'),
          (err: unknown) => err
        );
      } finally {
        await owner.query('ROLLBACK');
      }
      expect(thrown).toBeInstanceOf(AcquisitionLedgerLookupError);
      expect((thrown as Error).message).toContain('lookup failed');
    });

    it('keeps append-only deletion rejected for the owner and the ingest role', async () => {
      const migration = readFileSync(path.join(repoRoot, 'db/schemas/MIGRATION_acquisition_requests.sql'), 'utf8');
      const roleSql = readFileSync(path.join(repoRoot, 'db/roles/court_context_ingest.sql'), 'utf8');
      expect(migration).toContain('raw.acquisition_requests is append-only (delete of %)');
      expect(roleSql).toContain('grant select, insert, update on table raw.acquisition_requests to court_context_ingest');
      expect(roleSql).not.toMatch(/grant\s+delete\s+on\s+table\s+raw\.acquisition_requests/i);
      const grants = await owner.query<{ privilege_type: string }>(
        `SELECT privilege_type
         FROM information_schema.role_table_grants
         WHERE grantee = 'court_context_ingest'
           AND table_schema = 'raw'
           AND table_name = 'acquisition_requests'`
      );
      expect(grants.rows.map((row) => row.privilege_type).sort()).toEqual(['INSERT', 'SELECT', 'UPDATE']);
      const requestId = `keep-${randomUUID()}`;
      await owner.query(
        `INSERT INTO raw.acquisition_requests (
           request_id, pull_run_id, provider, league, endpoint_family, endpoint_path,
           scope_kind, scope_id, page_index, attempt, request_started_at, transport_error,
           archive_status, collector_name, collector_version
         ) VALUES (
           $1, 'run-keep', 'balldontlie', 'nba', 'games', '/v1/games',
           'global', 'all', 0, 1, '2026-10-01T18:00:00Z'::timestamptz, 'synthetic',
           'pending', 'unit-test', 'storage-it'
         )`,
        [requestId]
      );
      await expect(owner.query('DELETE FROM raw.acquisition_requests WHERE request_id = $1', [requestId])).rejects.toThrow(/append-only/);
      await expect(ingest.query('DELETE FROM raw.acquisition_requests WHERE request_id = $1', [requestId])).rejects.toMatchObject({
        code: '42501',
      });
      const still = await owner.query<{ n: number }>('SELECT count(*)::int AS n FROM raw.acquisition_requests WHERE request_id = $1', [
        requestId,
      ]);
      expect(still.rows[0]?.n).toBe(1);
      const constraints = await owner.query<{ name: string }>(
        `SELECT conname AS name
         FROM pg_constraint
         WHERE conrelid = 'raw.acquisition_requests'::regclass AND contype = 'f'`
      );
      expect(constraints.rows.map((row) => row.name)).toEqual(['acquisition_requests_parent_fk']);
    });
  });

  describe('s3-compatible', () => {
    async function coldRow(requestId: string, body: string): Promise<AcqLedgerColdRecord> {
      const env = await syntheticEnvelope({ requestId, started: '2026-10-01T18:00:00.000Z', body });
      const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date('2026-10-01T18:00:02.000Z') });
      if (archived.status !== 'ARCHIVED') throw new Error(archived.status);
      const row = ledgerRowFromEnvelope(env, archived);
      return {
        schema_version: 'acq-ledger-cold.v1',
        ...row,
        body_bytes: row.body_bytes,
        envelope_sha256: row.envelope_sha256 ?? '',
        s3_key: row.s3_key ?? '',
        parse_ok: true,
        parse_error: null,
        created_at: '2026-10-01T18:00:02.000000Z',
      };
    }

    it('publishes create-only gzip metadata and refuses a conflict', async () => {
      const requestId = `s3-${randomUUID()}`;
      const record = await coldRow(requestId, '{"ok":true}');
      const created = await publishAcquisitionColdRecord(store, record);
      expect(created.status).toBe('created');
      const head = await store.head(created.status === 'created' ? created.key : '');
      expect(head?.metadata['ledger-sha256']).toBe(created.status === 'created' ? created.sha256 : '');
      expect(head?.metadata['schema-version']).toBe('acq-ledger-cold.v1');
      const obj = await store.get(created.status === 'created' ? created.key : '');
      expect(obj?.body.subarray(0, 2).toString('hex')).toBe('1f8b');
      const text = gunzipSync(obj!.body).toString('utf8');
      expect(sha256(text)).toBe(head?.metadata['ledger-sha256']);
      const retry = await publishAcquisitionColdRecord(store, record);
      expect(retry).toMatchObject({ status: 'identical', sha256: created.status === 'created' ? created.sha256 : '' });
      const conflict = await publishAcquisitionColdRecord(store, { ...record, collector_version: 'other' });
      expect(conflict.status).toBe('conflict');
      const reread = await readAcquisitionColdRecord(store, requestId);
      expect(reread.status).toBe('ok');
      if (reread.status === 'ok') expect(reread.record.collector_version).toBe('storage-it');
      const provider = await store.get(record.s3_key);
      const again = await store.putIfAbsent({
        key: record.s3_key,
        body: Buffer.from('different-provider-bytes'),
        metadata: { 'body-sha256': 'ff'.repeat(32) },
        contentType: 'application/json',
        contentEncoding: 'gzip',
      });
      expect(again).toBe('exists');
      expect((await store.get(record.s3_key))?.body.equals(provider!.body)).toBe(true);
      expect(listCalls).toBe(0);
    });

    it('handles concurrent identical and conflicting publication', async () => {
      const sameId = `same-${randomUUID()}`;
      const same = await coldRow(sameId, '{"race":"same"}');
      const identical = await Promise.allSettled([
        publishAcquisitionColdRecord(store, same),
        publishAcquisitionColdRecord(store, same),
      ]);
      const stored = await readAcquisitionColdRecord(store, sameId);
      expect(stored.status).toBe('ok');
      if (stored.status === 'ok') {
        expect(stored.sha256).toBe(canonicalizeAcquisitionColdRecord(same).sha256);
      }
      expect(identical.some((item) => item.status === 'fulfilled' && item.value.status === 'created')).toBe(true);

      const raceId = `race-${randomUUID()}`;
      const left = await coldRow(raceId, '{"race":"left"}');
      const right = { ...left, collector_version: 'other-writer' };
      const conflicted = await Promise.allSettled([
        publishAcquisitionColdRecord(store, left),
        publishAcquisitionColdRecord(store, right),
      ]);
      const winner = await readAcquisitionColdRecord(store, raceId);
      const stable = await readAcquisitionColdRecord(store, raceId);
      expect(winner).toEqual(stable);
      expect(winner.status).toBe('ok');
      if (winner.status === 'ok') {
        expect([left.collector_version, right.collector_version]).toContain(winner.record.collector_version);
      }
      const createdCount = conflicted.filter((item) => item.status === 'fulfilled' && item.value.status === 'created').length;
      expect(createdCount).toBe(1);
      expect(listCalls).toBe(0);
    });

    it('reports missing, corrupt, and unsupported objects without listing the bucket', async () => {
      expect((await readAcquisitionColdRecord(store, `gone-${randomUUID()}`)).status).toBe('not_found');
      const corruptId = `bad-${randomUUID()}`;
      const { acquisitionColdKey } = await import('@/lib/acquisition/cold-ledger');
      await store.putIfAbsent({
        key: acquisitionColdKey(corruptId),
        body: Buffer.from('not-gzip'),
        metadata: { 'ledger-sha256': HASH, 'schema-version': 'acq-ledger-cold.v1' },
        contentType: 'application/json',
        contentEncoding: 'gzip',
      });
      expect((await readAcquisitionColdRecord(store, corruptId)).status).toBe('invalid_metadata');
      const otherId = `other-${randomUUID()}`;
      await store.putIfAbsent({
        key: acquisitionColdKey(otherId),
        body: (await import('node:zlib')).gzipSync(Buffer.from('{"schema_version":"other.v0"}')),
        metadata: { 'ledger-sha256': HASH, 'schema-version': 'other.v0' },
        contentType: 'application/json',
        contentEncoding: 'gzip',
      });
      expect((await readAcquisitionColdRecord(store, otherId)).status).toBe('unsupported_schema');
      expect(await store.get(`raw/source=balldontlie/missing/${randomUUID()}.json.gz`)).toBeNull();
      expect(listCalls).toBe(0);
    });
  });

  describe('end to end', () => {
    it('replays hot and cold, classifies one eligible row, and still refuses deletion', async () => {
      const requestId = `e2e-${randomUUID()}`;
      const env = await syntheticEnvelope({
        requestId,
        started: '2026-10-01T18:00:00.123Z',
        body: '{"score":1}',
      });
      const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date('2026-10-01T18:05:00.000Z') });
      expect(archived.status).toBe('ARCHIVED');
      const writer = createPgAcqLedgerWriter(owner);
      const pending = ledgerRowFromEnvelope(env, archived);
      pending.request_started_at = '2026-10-01T18:00:00.123456Z';
      await writer.insertRow(pending);
      await writer.recordParseResult(requestId, true, null);
      const hot = await lookupAcquisitionRequest(owner, requestId);
      expect(hot?.parse_ok).toBe(true);
      const published = await publishAcquisitionColdRecord(store, hot!);
      expect(published.status).toBe('created');
      const ledger = {
        getByRequestId(id: string) {
          return lookupAcquisitionRequest(owner, id);
        },
      };
      const hotReplay = await resolveAcquisitionReplay({ requestId, ledger, store });
      expect(hotReplay.status).toBe('ok');
      if (hotReplay.status === 'ok') {
        expect(hotReplay.source).toBe('hot');
        expect(hotReplay.envelope.response?.body).toContain('score');
      }
      const coldProof = await verifyColdAcquisition({ store, expected: hot!, now: new Date('2026-11-30T19:00:00.000Z') });
      expect(coldProof).toMatchObject({
        ok: true,
        reason: 'cold_replay_verified',
        metadataMatches: true,
        requestId,
        providerKey: hot?.s3_key,
        envelopeSha256: hot?.envelope_sha256,
        bodySha256: hot?.body_sha256,
      });
      const provider = await readArchivedEnvelope(store, hot!.s3_key);
      expect(provider.identity.request_id).toBe(requestId);

      const coldOnlyId = `cold-${randomUUID()}`;
      const coldEnv = await syntheticEnvelope({
        requestId: coldOnlyId,
        started: '2026-10-02T18:00:00.000Z',
        body: '{"score":2}',
      });
      const coldArchived = await archiveEnvelope({
        store,
        envelope: coldEnv,
        now: () => new Date('2026-10-02T18:05:00.000Z'),
      });
      expect(coldArchived.status).toBe('ARCHIVED');
      const coldRow = ledgerRowFromEnvelope(coldEnv, coldArchived);
      const coldRecord: AcqLedgerColdRecord = {
        schema_version: 'acq-ledger-cold.v1',
        ...coldRow,
        envelope_sha256: coldRow.envelope_sha256 ?? '',
        s3_key: coldRow.s3_key ?? '',
        parse_ok: true,
        parse_error: null,
        created_at: '2026-10-02T18:05:00.000000Z',
      };
      expect(await lookupAcquisitionRequest(owner, coldOnlyId)).toBeNull();
      expect((await publishAcquisitionColdRecord(store, coldRecord)).status).toBe('created');
      const coldReplay = await resolveAcquisitionReplay({ requestId: coldOnlyId, ledger, store });
      expect(coldReplay.status).toBe('ok');
      if (coldReplay.status === 'ok' && hotReplay.status === 'ok') {
        expect(coldReplay.source).toBe('cold');
        expect(coldReplay.envelope.response?.body).toContain('score');
        expect(hotReplay.envelope.response?.body).not.toBe(coldReplay.envelope.response?.body);
      }

      const content = await verifyAcquisitionContent(store, {
        requestId,
        s3Key: hot!.s3_key,
        envelopeSha256: hot!.envelope_sha256,
        bodySha256: hot!.body_sha256,
      });
      const flags = await owner.query<{ pinned: boolean; parent: boolean }>(
        `SELECT
           (
             EXISTS (SELECT 1 FROM display.scoreboard_games g WHERE g.games_request_id = $1 OR g.box_request_id = $1)
             OR EXISTS (SELECT 1 FROM display.scoreboard_collector_state s WHERE s.last_games_request_id = $1)
             OR EXISTS (SELECT 1 FROM display.scoreboard_game_odds o WHERE o.request_id = $1 OR o.withdrawn_request_id = $1)
             OR EXISTS (SELECT 1 FROM display.scoreboard_odds_state st WHERE st.last_success_request_id = $1)
           ) AS pinned,
           EXISTS (SELECT 1 FROM raw.acquisition_requests child WHERE child.parent_request_id = $1) AS parent`,
        [requestId]
      );
      const candidate: AcquisitionRetentionCandidate = {
        requestId,
        requestStartedAt: hot!.request_started_at,
        archiveStatus: hot!.archive_status,
        s3Key: hot!.s3_key,
        envelopeSha256: hot!.envelope_sha256,
        bodySha256: hot!.body_sha256,
        archivedAt: hot!.archived_at,
        httpStatus: hot!.http_status,
        parseOk: hot!.parse_ok,
        pinnedByForeignKey: flags.rows[0]!.pinned,
        referencedByParent: flags.rows[0]!.parent,
        applicationReferencesClear: true,
        coldEvidence: coldProof,
        reconciliationPending: false,
        objectExists: content.objectExists,
        archiveRequestId: content.identityMatches ? requestId : null,
        contentVerified: content.contentVerified,
        envelopeChecksumMatches: content.envelopeChecksumMatches,
        bodyChecksumMatches: content.bodyChecksumMatches,
      };
      expect(
        classifyAcquisitionRequest(candidate, { now: new Date('2026-11-30T19:00:00.000Z') }).status
      ).toBe('ELIGIBLE_VERIFIED');

      const recentId = `recent-${randomUUID()}`;
      const recentEnv = await syntheticEnvelope({
        requestId: recentId,
        started: '2026-11-29T18:00:00.000Z',
        body: '{"score":3}',
      });
      const recentArchived = await archiveEnvelope({ store, envelope: recentEnv, now: () => new Date('2026-11-29T18:05:00.000Z') });
      await writer.insertRow(ledgerRowFromEnvelope(recentEnv, recentArchived));
      await writer.recordParseResult(recentId, true, null);
      const recent = await lookupAcquisitionRequest(owner, recentId);
      expect(
        classifyAcquisitionRequest(
          { ...candidate, requestId: recentId, requestStartedAt: recent!.request_started_at, coldEvidence: { ...coldProof, requestId: recentId } },
          { now: new Date('2026-11-30T19:00:00.000Z') }
        ).status
      ).toBe('BLOCKED_RETENTION_WINDOW');

      const pinnedId = `pin-${randomUUID()}`;
      const pinnedEnv = await syntheticEnvelope({
        requestId: pinnedId,
        started: '2026-10-03T18:00:00.000Z',
        body: '{"score":4}',
      });
      const pinnedArchived = await archiveEnvelope({ store, envelope: pinnedEnv, now: () => new Date('2026-10-03T18:05:00.000Z') });
      await writer.insertRow(ledgerRowFromEnvelope(pinnedEnv, pinnedArchived));
      await owner.query(
        `INSERT INTO display.scoreboard_games (
           game_id, season, season_type, season_type_source, et_date,
           home_team_id, visitor_team_id, lifecycle, games_request_id,
           first_observed_at, last_observed_at, last_changed_at, polling_state
         ) VALUES (
           $1, 2026, 'regular', 'request_season_type', '2026-10-03',
           'home', 'away', 'final', $2,
           '2026-10-03T18:00:00Z', '2026-10-03T18:00:00Z', '2026-10-03T18:00:00Z', 'complete'
         )`,
        [`game-${pinnedId}`, pinnedId]
      );
      const scanned = await owner.query(ACQUISITION_DRY_RUN_SELECT_SQL, [25]);
      expect(scanned.rowCount).toBeGreaterThan(0);
      const pinnedFlag = await owner.query<{ pinned: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM display.scoreboard_games g WHERE g.games_request_id = $1) AS pinned`,
        [pinnedId]
      );
      expect(pinnedFlag.rows[0]?.pinned).toBe(true);
      expect(
        classifyAcquisitionRequest({ ...candidate, requestId: pinnedId, pinnedByForeignKey: true }, {
          now: new Date('2026-11-30T19:00:00.000Z'),
        }).status
      ).toBe('BLOCKED_FOREIGN_KEY_REFERENCE');

      const parentId = `parent-${randomUUID()}`;
      const childId = `child-${randomUUID()}`;
      const parentEnv = await syntheticEnvelope({
        requestId: parentId,
        started: '2026-10-04T18:00:00.000Z',
        body: '{"score":5}',
      });
      const parentArchived = await archiveEnvelope({ store, envelope: parentEnv, now: () => new Date('2026-10-04T18:05:00.000Z') });
      await writer.insertRow(ledgerRowFromEnvelope(parentEnv, parentArchived));
      await writer.insertRow({
        ...ledgerRowFromEnvelope(
          await syntheticEnvelope({ requestId: childId, started: '2026-10-04T19:00:00.000Z', body: '{"score":6}', parent: parentId }),
          null
        ),
        parent_request_id: parentId,
        http_status: null,
        transport_error: 'synthetic child',
        body_sha256: null,
        body_bytes: null,
        response_received_at: null,
        body_completed_at: null,
        s3_key: null,
        archive_status: 'pending',
        envelope_sha256: null,
        archived_at: null,
      });
      const parentFlags = await owner.query<{ parent: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM raw.acquisition_requests child WHERE child.parent_request_id = $1) AS parent`,
        [parentId]
      );
      expect(parentFlags.rows[0]?.parent).toBe(true);
      expect(
        classifyAcquisitionRequest(
          { ...candidate, requestId: parentId, referencedByParent: true, applicationReferencesClear: false },
          { now: new Date('2026-11-30T19:00:00.000Z') }
        ).status
      ).toBe('BLOCKED_APPLICATION_REFERENCE');

      const refusal = authorizeAcquisitionDeletion({
        now: new Date('2026-11-30T19:00:00.000Z'),
        expiresAt: '2026-11-30T20:00:00.000Z',
        digestMatches: true,
        rowsStillMatch: true,
        referencesStillClear: true,
        foreignKeyViolation: false,
        batchSize: 1,
      });
      expect(refusal).toMatchObject({ authorized: false, deleted: 0, s3Writes: 0 });
      expect(listCalls).toBe(0);
      expect(ACQ_LEDGER_COLUMNS).not.toContain('created_at');
    });
  });
});
