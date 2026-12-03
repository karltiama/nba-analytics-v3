/**
 * Finalizer and worker checks against the isolated loopback only.
 * The storage-it client rejects any host other than 127.0.0.1.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import type { Pool } from 'pg';
import type { SQSRecord } from 'aws-lambda';
import { createStorageItPgClient, createStorageItS3Client, loadStorageItEnv, type StorageItConfig } from '../../../../lib/acquisition/storage-it';
import { readPublishedGame, s3PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { claimPublicationOwner } from '@/lib/historical/props-publication-owner';
import { researchPointerKey } from '@/lib/historical/props-research-archive';
import { publishRestoration, restorationPointerKey } from '@/lib/historical/props-source-archive';
import { buildRestorationArtifact, CLOSING_COLUMNS, FIRST_SEEN_COLUMNS, SNAPSHOT_COLUMNS, type RestorationCell } from '@/lib/historical/props-source-restoration';
import { serveFinalizedHistorical } from '@/lib/historical/props-finalized-serving';
import { executeHistoricalFinalizer } from '../historical-finalizer';
import { InMemoryArchiveStore, buildArchiveEnvelope, writeArchiveObject, PLAYER_PROP_SNAPSHOT_SOURCE, type PlayerPropArchiveRow } from '../player-prop-snapshot-archive';
import { runS3CurrentPublication } from '../s3-worker-publication';
import type { LambdaEnv } from '../env';

const envFile = process.env.COURT_CONTEXT_STORAGE_IT_ENV
  ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
const enabled = existsSync(envFile);
const GAMES = ['940401', '940402', '940403', '940404', '940405', '940406', '940410', '940411', '940412', '940413'] as const;

function cell(columns: readonly string[], values: Record<string, string | null>): RestorationCell[] {
  return columns.map((column) => values[column] ?? null);
}

function artifact(gameId: string) {
  const values = {
    id: '1',
    game_id: gameId,
    player_id: '17',
    player_name: 'Neto',
    sportsbook: 'draftkings',
    prop_type: 'points',
    market_type: 'over_under',
    side: 'over',
    line_value: '20.5',
    odds_american: '-110',
    fetched_at: '2026-10-21 21:58:59.703+00',
  };
  return buildRestorationArtifact({
    gameId,
    snapshots: [cell(SNAPSHOT_COLUMNS, values)],
    closing: [cell(CLOSING_COLUMNS, values)],
    firstSeen: [cell(FIRST_SEEN_COLUMNS, values)],
  });
}

function queryFor(config: StorageItConfig, gameId: string) {
  const client = createStorageItPgClient(config);
  return {
    client,
    query: async (sql: string, params?: readonly unknown[]) => {
      if (/insert|update|delete|truncate|drop/i.test(sql)) throw new Error(`finalizer write is not allowed: ${sql}`);
      if (sql.includes('pg_try_advisory_lock') || sql.includes('pg_advisory_unlock')) {
        return client.query(sql, params as never[]);
      }
      if (sql.includes('FROM analytics.games')) {
        return { rows: [{ game_id: gameId, season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' }] };
      }
      return { rows: [] };
    },
  };
}

describe.skipIf(!enabled)('isolated finalizer publication', () => {
  let config: StorageItConfig;

  afterAll(async () => {
    if (!config) return;
    const s3 = createStorageItS3Client(config);
    for (const gameId of GAMES) {
      for (const schema of ['props-source-restoration.v1', 'props-observations.v1', 'props-research.v1', 'props-research.v2', 'props-publication-owner.v1']) {
        const prefix = `historical-props/schema=${schema}/game=${gameId}/`;
        const listed = await s3.send(new ListObjectsV2Command({ Bucket: config.s3Bucket, Prefix: prefix }));
        for (const item of listed.Contents ?? []) {
          if (item.Key) await s3.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: item.Key }));
        }
      }
    }
  });

  it('covers restoration, research, neither, both, denial, corruption, and a duplicate attempt', async () => {
    config = loadStorageItEnv(envFile);
    const s3 = createStorageItS3Client(config);
    const pg = createStorageItPgClient(config);
    await pg.connect();
    const before = await historicalCounts(pg);
    await pg.end();

    const restoration = s3PropsObjectStore(s3, config.s3Bucket);
    await publishRestoration(restoration, artifact('940401'), { coverageComplete: false });
    const restorationKeys = await listKeys(s3, config.s3Bucket, '940401');
    const restored = queryFor(config, '940401');
    await restored.client.connect();
    const restoredRun = await executeHistoricalFinalizer({
      query: restored,
      archiveStore: new InMemoryArchiveStore(),
      observationStore: restoration,
      researchStore: restoration,
    });
    await restored.client.end();
    expect(restoredRun.results).toEqual([{ gameId: '940401', status: 'already_preserved', reason: 'restoration_owned' }]);
    expect(await listKeys(s3, config.s3Bucket, '940401')).toEqual(restorationKeys);

    const empty = s3PropsObjectStore(s3, config.s3Bucket);
    const neither = queryFor(config, '940402');
    await neither.client.connect();
    const neitherRun = await executeHistoricalFinalizer({
      query: neither,
      archiveStore: new InMemoryArchiveStore(),
      observationStore: empty,
      researchStore: empty,
    });
    await neither.client.end();
    expect(neitherRun.results[0]?.status).toBe('incomplete');
    expect(await listKeys(s3, config.s3Bucket, '940402')).toEqual([]);

    const research = s3PropsObjectStore(s3, config.s3Bucket);
    await research.putPointer(researchPointerKey('940403'), Buffer.from(`${JSON.stringify({ gameId: '940403', schema: 'props-research.v2' })}\n`), { ifNoneMatch: '*' });
    const researchKeys = await listKeys(s3, config.s3Bucket, '940403');
    const researchQuery = queryFor(config, '940403');
    await researchQuery.client.connect();
    const researchRun = await executeHistoricalFinalizer({
      query: researchQuery,
      archiveStore: new InMemoryArchiveStore(),
      observationStore: research,
      researchStore: research,
    });
    await researchQuery.client.end();
    expect(['already_finalized', 'failed']).toContain(researchRun.results[0]?.status);
    expect(await listKeys(s3, config.s3Bucket, '940403')).toEqual(researchKeys);

    const both = s3PropsObjectStore(s3, config.s3Bucket);
    await publishRestoration(both, artifact('940404'), { coverageComplete: false });
    await both.putPointer(researchPointerKey('940404'), Buffer.from(`${JSON.stringify({ gameId: '940404' })}\n`), { ifNoneMatch: '*' });
    const bothKeys = await listKeys(s3, config.s3Bucket, '940404');
    const bothQuery = queryFor(config, '940404');
    await bothQuery.client.connect();
    const bothRun = await executeHistoricalFinalizer({
      query: bothQuery,
      archiveStore: new InMemoryArchiveStore(),
      observationStore: both,
      researchStore: both,
    });
    await bothQuery.client.end();
    expect(bothRun.results).toEqual([{ gameId: '940404', status: 'conflict', reason: 'publication_ownership' }]);
    expect(await listKeys(s3, config.s3Bucket, '940404')).toEqual(bothKeys);

    const deniedStore = s3PropsObjectStore(s3, config.s3Bucket);
    deniedStore.locate = async (key) => key.includes('source-restoration') ? 'denied' : 'missing';
    const denied = queryFor(config, '940405');
    await denied.client.connect();
    const deniedRun = await executeHistoricalFinalizer({
      query: denied,
      archiveStore: new InMemoryArchiveStore(),
      observationStore: deniedStore,
      researchStore: deniedStore,
    });
    await denied.client.end();
    expect(deniedRun.results).toEqual([{ gameId: '940405', status: 'failed', reason: 'denied' }]);
    expect(await listKeys(s3, config.s3Bucket, '940405')).toEqual([]);

    const corrupt = s3PropsObjectStore(s3, config.s3Bucket);
    await publishRestoration(corrupt, artifact('940406'), { coverageComplete: false });
    const pointerObject = await corrupt.get(restorationPointerKey('940406'), 4096);
    const pointer = JSON.parse(pointerObject!.body.toString('utf8')) as { objectKey: string };
    await s3.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: pointer.objectKey }));
    const corruptKeys = await listKeys(s3, config.s3Bucket, '940406');
    const corruptQuery = queryFor(config, '940406');
    await corruptQuery.client.connect();
    const corruptRun = await executeHistoricalFinalizer({
      query: corruptQuery,
      archiveStore: new InMemoryArchiveStore(),
      observationStore: corrupt,
      researchStore: corrupt,
    });
    await corruptQuery.client.end();
    expect(corruptRun.results).toEqual([{ gameId: '940406', status: 'failed', reason: 'corrupt' }]);
    expect(await listKeys(s3, config.s3Bucket, '940406')).toEqual(corruptKeys);

    const claims = await Promise.all([
      claimPublicationOwner(restoration, '940401', 'research'),
      claimPublicationOwner(restoration, '940401', 'restoration'),
    ]);
    expect(claims.every((claim) => claim === 'owned' || claim === 'blocked')).toBe(true);
    expect(await listKeys(s3, config.s3Bucket, '940401')).toEqual(restorationKeys);

    const afterPg = createStorageItPgClient(config);
    await afterPg.connect();
    expect(await historicalCounts(afterPg)).toEqual(before);
    await afterPg.end();
  });

  it('replays a missing control row without historical writes and keeps current-board mode', async () => {
    config = loadStorageItEnv(envFile);
    const pg = createStorageItPgClient(config);
    await pg.connect();
    await pg.query(`
      CREATE TABLE IF NOT EXISTS raw.player_prop_game_runs (
        pull_run_id bigint,
        game_id text,
        status text,
        archive_status text,
        archive_key text,
        rows_stored integer,
        rows_fetched integer,
        provider_attempts integer
      )
    `);
    const before = await historicalCounts(pg);
    await pg.end();
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        if (/player_prop_snapshots_v2|prop_decision_lines|prop_first_seen_lines/i.test(sql)) {
          throw new Error(`historical relation was queried: ${sql}`);
        }
        const client = createStorageItPgClient(config);
        await client.connect();
        try {
          return await client.query(sql, params);
        } finally {
          await client.end();
        }
      },
    };
    const env: LambdaEnv = {
      dbUrl: 'postgres://storage_it@127.0.0.1:55432/court_context_storage_it',
      apiKey: 'unused',
      preferredVendor: 'draftkings',
      storePropRawJson: false,
      propRawJsonSampleRate: 0,
      s3ArchiveEnabled: false,
      nbaDataBucket: config.s3Bucket,
      nbaRawPrefix: 'raw',
      awsRegion: 'us-east-1',
    };
    await expect(runS3CurrentPublication({
      pool: pool as unknown as Pool,
      env,
      record: { messageId: 'r3d-replay', attributes: { ApproximateReceiveCount: '1' } } as SQSRecord,
      msg: { runId: 940499, gameId: '940499', bdlGameId: 940499, date: '2026-12-15' },
      deadlineMs: Date.now() + 10000,
      deps: {
        currentBoardStore: {
          async get() { return null; },
          async putIfAbsent() { throw new Error('expired replay must not write'); },
          async putPointer() { throw new Error('expired replay must not write'); },
        },
      },
    })).rejects.toThrow(/expired control row has no current pointer/);
    const after = createStorageItPgClient(config);
    await after.connect();
    expect(await historicalCounts(after)).toEqual(before);
    await after.end();
  });

  it('publishes a newer complete game on the loopback and leaves retired relations unchanged', async () => {
    config = loadStorageItEnv(envFile);
    const s3 = createStorageItS3Client(config);
    const objects = s3PropsObjectStore(s3, config.s3Bucket);
    const pg = createStorageItPgClient(config);
    await pg.connect();
    const before = await historicalCounts(pg);
    await pg.end();

    const archives = new InMemoryArchiveStore();
    await storePull(archives, '940410', '10', '2026-12-15T18:00:00.000Z', [
      { playerId: '17', line: '20.5', odds: -110 },
      { playerId: '18', line: '5.5', odds: 120 },
    ]);
    await storePull(archives, '940410', '11', '2026-12-15T22:48:00.000Z', [
      { playerId: '17', line: '21.5', odds: -125 },
    ]);
    const query = loopbackQuery(config, [
      { game_id: '940411', season: '2026', start_time: '2026-12-16T02:00:00.000Z', status: 'Final' },
      { game_id: '940410', season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' },
    ], {
      '940411': [{ pull_run_id: '9', status: 'started', archive_status: 'pending', archive_key: null, completed_at: null, universe: null }],
      '940410': [
        { pull_run_id: '10', status: 'success', archive_status: 'archived', archive_key: 'pull-940410-10', completed_at: '2026-12-15T18:05:00.000Z', universe: 'broad' },
        { pull_run_id: '11', status: 'success', archive_status: 'archived', archive_key: 'pull-940410-11', completed_at: '2026-12-15T22:50:00.000Z', universe: 'closing' },
      ],
    });
    const first = await executeHistoricalFinalizer({
      query,
      archiveStore: archives,
      observationStore: objects,
      researchStore: objects,
      maxGames: 5,
      now: new Date('2026-12-16T12:00:00.000Z'),
    });
    expect(first.results.map((row) => [row.gameId, row.status])).toEqual([
      ['940411', 'pending'],
      ['940410', 'complete'],
    ]);
    const served = await serveFinalizedHistorical({
      dateEt: '2026-12-15',
      gameId: '940410',
      limit: 25,
      offset: 0,
      store: objects,
    });
    expect(served.sourceTable).toBe('s3.props_research');
    // Fixed-threshold research keeps 20.5 as its own market even after the board moves to 21.5.
    expect(served.rows.map((row) => [row.playerId, row.lineValue]).sort()).toEqual([[17, 20.5], [17, 21.5], [18, 5.5]]);
    const archived = await readPublishedGame(objects, 940410);
    expect(archived.rows.map((row) => [row.playerId, row.lineValue]).sort()).toEqual([[17, '20.5'], [17, '21.5'], [18, '5.5']]);
    const duplicate = await executeHistoricalFinalizer({
      query,
      archiveStore: archives,
      observationStore: objects,
      researchStore: objects,
      maxGames: 5,
      now: new Date('2026-12-16T12:00:00.000Z'),
    });
    expect(duplicate.results.find((row) => row.gameId === '940410')?.status).toBe('already_finalized');

    const named = await executeHistoricalFinalizer({
      query: loopbackQuery(config, [
        { game_id: '940412', season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' },
      ], {
        '940412': [{ pull_run_id: '12', status: 'success', archive_status: 'archived', archive_key: 'pull-940412-12', completed_at: '2026-12-15T18:05:00.000Z', universe: 'broad' }],
      }),
      archiveStore: archives,
      observationStore: objects,
      researchStore: objects,
      gameId: '940412',
      maxGames: 5,
    });
    expect(named.results[0]).toMatchObject({ gameId: '940412', status: 'missing_close' });

    const mismatched = new InMemoryArchiveStore();
    await storePull(mismatched, '940413', '13', '2026-12-15T22:48:00.000Z', [
      { playerId: '17', line: '21.5', odds: -125 },
    ]);
    const stored = mismatched.objects.get('pull-940413-13');
    if (!stored) throw new Error('checksum fixture was not stored');
    stored.metadata.checksum = 'f'.repeat(64);
    const mismatchRun = await executeHistoricalFinalizer({
      query: loopbackQuery(config, [
        { game_id: '940413', season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' },
      ], {
        '940413': [{ pull_run_id: '13', status: 'success', archive_status: 'archived', archive_key: 'pull-940413-13', completed_at: '2026-12-15T22:50:00.000Z', universe: 'closing' }],
      }),
      archiveStore: mismatched,
      observationStore: objects,
      researchStore: objects,
      gameId: '940413',
      maxGames: 5,
    });
    expect(mismatchRun.results[0]).toMatchObject({ gameId: '940413', status: 'incomplete', reason: 'incomplete' });
    expect(await listKeys(s3, config.s3Bucket, '940413')).toEqual([]);

    const after = createStorageItPgClient(config);
    await after.connect();
    expect(await historicalCounts(after)).toEqual(before);
    await after.end();
  });
});

async function storePull(
  store: InMemoryArchiveStore,
  gameId: string,
  pullId: string,
  observedAt: string,
  markets: Array<{ playerId: string; line: string; odds: number }>,
): Promise<void> {
  const rows: PlayerPropArchiveRow[] = markets.map((market) => ({
    game_id: gameId,
    source_game_id: Number(gameId),
    player_id: market.playerId,
    source_player_id: Number(market.playerId),
    player_name: `Player ${market.playerId}`,
    team_id: '1',
    opponent_id: '2',
    sportsbook: 'draftkings',
    prop_type: 'points',
    market_type: 'over_under',
    side: 'over',
    line_value: Number(market.line),
    odds_american: market.odds,
    odds_decimal: 1.91,
    implied_probability: 0.52,
    snapshot_at: observedAt,
    game_start_time: '2026-12-15T23:00:00.000Z',
    source: PLAYER_PROP_SNAPSHOT_SOURCE,
    pull_run_id: Number(pullId),
    game_run_id: `${pullId}:${gameId}`,
    provider_updated_at: null,
    raw_json: { id: Number(market.playerId) },
  }));
  const envelope = buildArchiveEnvelope({
    season: 2026,
    pullRunId: Number(pullId),
    gameId,
    sourceGameId: Number(gameId),
    gameDate: '2026-12-15',
    snapshotAt: observedAt,
    gameStartTime: '2026-12-15T23:00:00.000Z',
    rows,
    observation: { observedAt, controllerEnqueuedAt: observedAt },
  });
  const written = await writeArchiveObject({ store, key: `pull-${gameId}-${pullId}`, envelope });
  if (!written.ok) throw new Error(`test archive ${gameId} ${pullId} was not stored`);
}

function loopbackQuery(
  config: StorageItConfig,
  games: ReadonlyArray<Record<string, unknown>>,
  runsByGame: Record<string, ReadonlyArray<Record<string, unknown>>>,
) {
  let client: ReturnType<typeof createStorageItPgClient> | null = null;
  return {
    query: async (sql: string, params?: readonly unknown[]) => {
      if (/insert|update|delete|truncate|drop/i.test(sql)) throw new Error(`finalizer write is not allowed: ${sql}`);
      if (sql.includes('pg_try_advisory_lock')) {
        client = createStorageItPgClient(config);
        await client.connect();
        return client.query(sql, params as never[]);
      }
      if (sql.includes('pg_advisory_unlock')) {
        const result = await client!.query(sql, params as never[]);
        await client!.end();
        client = null;
        return result;
      }
      if (sql.includes('FROM analytics.games')) return { rows: games };
      return { rows: runsByGame[String(params?.[0] ?? '')] ?? [] };
    },
  };
}

async function listKeys(s3: ReturnType<typeof createStorageItS3Client>, bucket: string, gameId: string): Promise<string[]> {
  const keys: string[] = [];
  for (const schema of ['props-source-restoration.v1', 'props-observations.v1', 'props-research.v1', 'props-research.v2', 'props-publication-owner.v1']) {
    const listed = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `historical-props/schema=${schema}/game=${gameId}/`,
    }));
    for (const item of listed.Contents ?? []) if (item.Key) keys.push(item.Key);
  }
  return keys.sort();
}

async function historicalCounts(pg: { query(sql: string): Promise<{ rows: Array<{ count: string }> }> }): Promise<Record<string, string>> {
  const counts: Record<string, string> = {};
  for (const relation of ['raw.player_prop_snapshots_v2', 'research.prop_decision_lines', 'research.prop_first_seen_lines']) {
    const present = await pg.query(
      `SELECT to_regclass('${relation}') IS NOT NULL AS count`
    );
    if (present.rows[0]?.count !== true && present.rows[0]?.count !== 't' && String(present.rows[0]?.count) !== 'true') {
      counts[relation] = 'absent';
      continue;
    }
    const counted = await pg.query(`SELECT count(*)::text AS count FROM ${relation}`);
    counts[relation] = counted.rows[0]?.count ?? '0';
  }
  return counts;
}
