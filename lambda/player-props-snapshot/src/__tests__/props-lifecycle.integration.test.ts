import path from 'node:path';
import { homedir } from 'node:os';
import { GetObjectCommand, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { SQSRecord } from 'aws-lambda';
import { createStorageItPgClient, createStorageItS3Client, loadStorageItEnv, type StorageItConfig } from '../../../../lib/acquisition/storage-it';
import { readPublishedGame, s3PropsObjectStore } from '../../../../lib/historical/props-observation-archive';
import { readResearchArtifact } from '../../../../lib/historical/props-research-archive';
import { betWon, type ResearchGame } from '../../../../lib/historical/props-research';
import { movementFor, quickBuildObservations } from '../../../../lib/historical/props-observation';
import { finalizeHistoricalGame, observationsFromPulls, type ArchivedPull } from '../../../../lib/historical/props-lifecycle';
import { serveFinalizedHistorical } from '../../../../lib/historical/props-finalized-serving';
import { runPropsControlRetention } from '../../../../lib/historical/props-control-retention';
import { executeHistoricalFinalizer } from '../historical-finalizer';
import { runS3CurrentPublication } from '../s3-worker-publication';
import { verifyStoredArchive } from '../player-prop-snapshot-archive';
import { createGameRun, createPullRun } from '../bulk-writers';
import { readCurrentPointer } from '../f39b/publish';
import { fetchPlayerPropsForGame } from '../fetch';
import { PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES } from '../../../../lib/ops/storage-growth-bounds';
import type { CurrentPropsObjectStore } from '../f39b/store';
import type { LambdaEnv } from '../env';
import type { BdlPlayerPropRow } from '../types';

const GAME: ResearchGame = { gameId: '930001', season: '2026', startTime: '2026-12-15T23:00:00.000Z', status: 'Final' };

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1';
const service = enabled ? describe : describe.skip;
const envFile = process.env.COURT_CONTEXT_STORAGE_IT_ENV ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');

function minioBoard(client: S3Client, bucket: string, counts: { get: number; put: number; getBytes: number; putBytes: number; pullPuts: number; pullPutBytes: number; currentPuts: number; currentPutBytes: number }): CurrentPropsObjectStore {
  return {
    async get(key) {
      counts.get += 1;
      try {
        const found = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const bytes = found.Body ? Buffer.from(await found.Body.transformToByteArray()) : Buffer.alloc(0);
        counts.getBytes += bytes.length;
        return { body: bytes, metadata: found.Metadata ?? {}, etag: found.ETag ?? '"none"' };
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        if (name === 'NoSuchKey' || name === 'NotFound') return null;
        throw error;
      }
    },
    async put(key, body, metadata, condition) {
      counts.put += 1;
      counts.putBytes += body.length;
      if (key.includes('entity=player_prop_snapshots')) {
        counts.pullPuts += 1;
        counts.pullPutBytes += body.length;
      } else if (key.includes('entity=player_prop_current')) {
        counts.currentPuts += 1;
        counts.currentPutBytes += body.length;
      }
      try {
        const written = await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          Metadata: metadata,
          IfNoneMatch: condition.kind === 'if-none-match' ? '*' : undefined,
          IfMatch: condition.kind === 'if-match' ? condition.etag : undefined,
        }));
        return { ok: true, etag: written.ETag ?? '"created"', created: condition.kind === 'if-none-match' };
      } catch (error) {
        const status = typeof error === 'object' && error && '$metadata' in error
          ? Number((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode)
          : 0;
        if (status === 409 || status === 412) return { ok: false, status, etag: null };
        throw error;
      }
    },
    async putIfAbsent(key, body, metadata) {
      const created = await this.put(key, body, metadata, { kind: 'if-none-match', etag: '*' });
      if (created.ok) return 'created';
      const existing = await this.get(key);
      if (existing && Buffer.compare(existing.body, body) === 0) return 'precondition_failed';
      return 'conditional_conflict';
    },
  };
}

service('integrated props lifecycle on isolated storage', () => {
  let config: StorageItConfig;
  let pool: Pool | null = null;

  afterAll(async () => {
    if (pool) await pool.end();
    if (!config) return;
    const s3 = createStorageItS3Client(config);
    for (const prefix of [
      'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/game_date=2026-12-15/game_id=930001/',
      'current/source=balldontlie/league=nba/entity=player_prop_current/game_id=930001/',
      'historical-props/schema=props-observations.v1/game=930001/',
      'historical-props/schema=props-research.v1/game=930001/',
      'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/game_date=2026-12-16/game_id=930002/',
      'current/source=balldontlie/league=nba/entity=player_prop_current/game_id=930002/',
      'historical-props/schema=props-observations.v1/game=930002/',
      'historical-props/schema=props-research.v1/game=930002/',
    ]) {
      const listed = await s3.send(new ListObjectsV2Command({ Bucket: config.s3Bucket, Prefix: prefix }));
      for (const item of listed.Contents ?? []) {
        if (item.Key) await s3.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: item.Key }));
      }
    }
    const pg = createStorageItPgClient(config);
    await pg.connect();
    try {
      await pg.query(`DELETE FROM raw.player_prop_game_runs WHERE game_id IN ('930001', '930002')`);
      await pg.query(`DELETE FROM raw.player_prop_pull_runs WHERE game_ids_queried && ARRAY['930001','930002']::text[]`);
      await pg.query(`DELETE FROM analytics.games WHERE game_id IN ('930001', '930002')`);
    } finally {
      await pg.end();
    }
  });

  it('processes a game through the worker without the historical relations', async () => {
    config = loadStorageItEnv(envFile);
    pool = new Pool({
      host: config.pgHost,
      port: config.pgPort,
      database: config.pgDatabase,
      user: config.pgUser,
      password: config.pgPassword,
      ssl: false,
      max: 4,
      connectionTimeoutMillis: 5000,
      statement_timeout: 8000,
    });
    const queries: string[] = [];
    const originalConnect = pool.connect.bind(pool);
    pool.connect = ((callback?: (err: Error | undefined, client: import('pg').PoolClient, release: () => void) => void) => {
      const wrap = (client: import('pg').PoolClient) => {
        if (!('logged' in client)) {
          const clientQuery = client.query.bind(client);
          client.query = ((text: unknown, values?: unknown, done?: unknown) => {
            const sql = typeof text === 'string' ? text : (text as { text?: string } | null)?.text;
            if (sql) queries.push(sql);
            return clientQuery(text as never, values as never, done as never);
          }) as typeof client.query;
          Object.defineProperty(client, 'logged', { value: true });
        }
        return client;
      };
      if (typeof callback === 'function') {
        return originalConnect((err, client, release) => callback(err, client ? wrap(client) : client, release));
      }
      return originalConnect().then(wrap);
    }) as typeof pool.connect;

    await pool.query('CREATE SCHEMA IF NOT EXISTS raw');
    await pool.query('CREATE SCHEMA IF NOT EXISTS analytics');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS raw.player_prop_pull_runs (
        pull_run_id bigserial PRIMARY KEY,
        pulled_at timestamptz NOT NULL DEFAULT now(),
        provider text NOT NULL DEFAULT 'balldontlie',
        game_ids_queried text[],
        rows_returned integer,
        rows_stored integer,
        status text NOT NULL DEFAULT 'started',
        error_message text,
        metadata jsonb,
        completed_at timestamptz
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS raw.player_prop_game_runs (
        pull_run_id bigint NOT NULL REFERENCES raw.player_prop_pull_runs(pull_run_id),
        game_id text NOT NULL,
        status text NOT NULL DEFAULT 'started',
        rows_fetched integer NOT NULL DEFAULT 0,
        rows_stored integer NOT NULL DEFAULT 0,
        rows_archived integer NOT NULL DEFAULT 0,
        archive_object_count integer NOT NULL DEFAULT 0,
        archive_completed_at timestamptz,
        archive_status text NOT NULL DEFAULT 'pending',
        archive_error text,
        archive_key text,
        error_message text,
        provider_attempts integer NOT NULL DEFAULT 0,
        universe text,
        started_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (pull_run_id, game_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS raw.player_prop_daily_attempts (
        et_day date PRIMARY KEY,
        attempts integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS analytics.games (
        game_id text PRIMARY KEY,
        season text NOT NULL,
        start_time timestamptz,
        status text,
        home_team_id integer,
        away_team_id integer
      )
    `);
    const beforeRelations = await pool.query<{ snapshots: string | null; closing: string | null; first_seen: string | null }>(
      `SELECT to_regclass('raw.player_prop_snapshots_v2')::text AS snapshots,
              to_regclass('research.prop_decision_lines')::text AS closing,
              to_regclass('research.prop_first_seen_lines')::text AS first_seen`
    );
    const sizeBefore = await pool.query<{ bytes: string; pull_runs: string; game_runs: string; attempts: string }>(
      `SELECT pg_database_size(current_database())::text AS bytes,
              pg_total_relation_size('raw.player_prop_pull_runs')::text AS pull_runs,
              pg_total_relation_size('raw.player_prop_game_runs')::text AS game_runs,
              pg_total_relation_size('raw.player_prop_daily_attempts')::text AS attempts`
    );
    await pool.query(
      `INSERT INTO analytics.games (game_id, season, start_time, status, home_team_id, away_team_id)
       VALUES ('930001', '2026', '2026-12-15T23:00:00Z', 'Scheduled', 1, 2)
       ON CONFLICT (game_id) DO UPDATE SET status = 'Scheduled', start_time = EXCLUDED.start_time`
    );

    const counts = { get: 0, put: 0, getBytes: 0, putBytes: 0, providerBytes: 0, pullPuts: 0, pullPutBytes: 0, currentPuts: 0, currentPutBytes: 0 };
    const store = minioBoard(createStorageItS3Client(config), config.s3Bucket, counts);
    const env: LambdaEnv = {
      dbUrl: 'postgres://isolated',
      apiKey: 'not-used',
      preferredVendor: 'draftkings',
      storePropRawJson: true,
      propRawJsonSampleRate: 1,
      s3ArchiveEnabled: true,
      nbaDataBucket: config.s3Bucket,
      nbaRawPrefix: 'raw',
      awsRegion: 'us-east-1',
    };
    const previous = {
      interval: process.env.BDL_RATE_LIMIT_INTERVAL_MS,
      requests: process.env.BDL_RATE_LIMIT_MAX_REQUESTS,
      burst: process.env.BDL_RATE_LIMIT_BURST,
      retries: process.env.BDL_RATE_LIMIT_MAX_RETRIES,
    };
    process.env.BDL_RATE_LIMIT_INTERVAL_MS = '13000';
    process.env.BDL_RATE_LIMIT_MAX_REQUESTS = '1';
    process.env.BDL_RATE_LIMIT_BURST = '1';
    process.env.BDL_RATE_LIMIT_MAX_RETRIES = '0';
    let fetches = 0;
    let failOnce = true;
    const record = { messageId: 'm9d-lifecycle', attributes: { ApproximateReceiveCount: '1' } } as SQSRecord;
    const started = process.hrtime.bigint();
    try {
      const books = ['draftkings', 'fanduel', 'betmgm', 'caesars'];
      const props = ['points', 'rebounds', 'assists', 'threes', 'points_rebounds_assists'];
      const lines = ['18.5', '20.5', '21.5', '22.5'];
      const combos = books.flatMap((vendor) => props.flatMap((prop) => Array.from({ length: 20 }, (_, player) => ({ vendor, prop, player: player + 1 }))));
      const makeRows = (pullIndex: number, count: number): BdlPlayerPropRow[] => {
        const rows = combos.slice(0, count).map((combo, index) => ({
          id: pullIndex * 10000 + index,
          game_id: 930001,
          player_id: combo.player,
          vendor: combo.vendor,
          prop_type: combo.prop,
          line_value: lines[pullIndex % lines.length]!,
          market: { type: 'over_under' as const, over_odds: -110, under_odds: -110 },
          updated_at: '2026-12-15T18:00:00.000Z',
        }));
        if (pullIndex === 6) {
          rows.push({
            id: 900000,
            game_id: 930001,
            player_id: 1,
            vendor: 'draftkings',
            prop_type: 'points',
            line_value: '24.5',
            market: { type: 'over_under', over_odds: -130, under_odds: 110 },
            updated_at: '2026-12-15T21:00:00.000Z',
          });
        }
        return rows;
      };
      const runPull = async (observedAt: string, rows: BdlPlayerPropRow[] | 'fail') => {
        const runId = await createPullRun(pool!, ['930001']);
        await createGameRun(pool!, runId, '930001');
        const outcome = await runS3CurrentPublication({
          pool: pool!,
          env,
          record,
          msg: { runId, gameId: '930001', bdlGameId: 930001, date: '2026-12-15' },
          deadlineMs: undefined,
          deps: {
            currentBoardStore: store,
            admit: async () => ({ mode: 'current_only', reason: 'isolated', pressure: 'ok', boundBytes: PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES, settle: async () => undefined }),
            fetchPlayerProps: (async (_key, _game, options) => {
              if (options?.onBeforeRequest) await options.onBeforeRequest();
              fetches += 1;
              if (rows === 'fail') throw new Error('player_props 500');
              counts.providerBytes += Buffer.byteLength(JSON.stringify({ data: rows, meta: { next_cursor: null } }));
              return {
                rows,
                pages: [{ httpStatus: 200, payload: { data: rows, meta: { next_cursor: null } } }],
                observation: { requestStartedAt: new Date(observedAt), responseReceivedAt: new Date(observedAt), attempts: [{}] },
              };
            }) as typeof fetchPlayerPropsForGame,
          },
        });
        return { runId, outcome };
      };

      const required: number[] = [];
      for (let index = 0; index < 7; index += 1) {
        const ran = await runPull(`2026-12-15T${String(16 + index).padStart(2, '0')}:00:00.000Z`, makeRows(index, 360));
        expect(ran.outcome.kind).toBe('success');
        required.push(ran.runId);
      }
      await expect(runPull('2026-12-15T22:00:00.000Z', 'fail')).rejects.toThrow(/player_props 500/);
      if (failOnce) {
        failOnce = false;
        const retried = await runPull('2026-12-15T22:10:00.000Z', [{
          id: 910000,
          game_id: 930001,
          player_id: 99,
          vendor: 'draftkings',
          prop_type: 'rebounds',
          line_value: '6.5',
          market: { type: 'over_under', over_odds: -110, under_odds: -110 },
          updated_at: '2026-12-15T22:10:00.000Z',
        }]);
        expect(retried.outcome.kind).toBe('success');
        required.push(retried.runId);
      }
      const fetchesBeforeDuplicate = fetches;
      const duplicate = await runS3CurrentPublication({
        pool,
        env,
        record,
        msg: { runId: required[0]!, gameId: '930001', bdlGameId: 930001, date: '2026-12-15' },
        deadlineMs: undefined,
        deps: {
          currentBoardStore: store,
          admit: async () => ({ mode: 'current_only', reason: 'isolated', pressure: 'ok', boundBytes: PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES, settle: async () => undefined }),
          fetchPlayerProps: (async () => {
            fetches += 1;
            throw new Error('duplicate delivery fetched again');
          }) as typeof fetchPlayerPropsForGame,
        },
      });
      expect(duplicate.kind).toBe('success');
      expect(fetches).toBe(fetchesBeforeDuplicate);
      await expect(runPull('2026-12-15T23:30:00.000Z', makeRows(0, 1))).rejects.toThrow(/post_tip/);
      await pool.query(`UPDATE analytics.games SET status = 'Final' WHERE game_id = '930001'`);
      const runs = await pool.query<{ pull_run_id: string; status: string; archive_status: string; archive_key: string | null }>(
        `SELECT pull_run_id::text, status, archive_status, archive_key
           FROM raw.player_prop_game_runs
          WHERE game_id = '930001'
          ORDER BY pull_run_id`
      );
      const pulls: ArchivedPull[] = [];
      for (const run of runs.rows) {
        if (run.archive_status !== 'archived' || !run.archive_key) {
          pulls.push({
            pullRunId: run.pull_run_id,
            coverage: run.status === 'started' ? 'pending' : 'failed',
            archiveKey: run.archive_key,
            observedAt: null,
            controllerEnqueuedAt: null,
            observationClock: null,
            rows: [],
          });
          continue;
        }
        const verified = await verifyStoredArchive({ store, key: run.archive_key });
        expect(verified.ok).toBe(true);
        if (!verified.ok) continue;
        pulls.push({
          pullRunId: run.pull_run_id,
          coverage: 'archived',
          archiveKey: run.archive_key,
          observedAt: verified.envelope.observed_at ?? null,
          controllerEnqueuedAt: verified.envelope.controller_enqueued_at ?? null,
          observationClock: verified.envelope.observation_clock ?? null,
          rows: verified.envelope.rows.map((row) => ({
            playerId: Number(row.player_id),
            playerName: row.player_name,
            teamId: row.team_id == null ? null : Number(row.team_id),
            sportsbook: row.sportsbook,
            propType: row.prop_type,
            marketType: row.market_type,
            side: row.side,
            lineValue: row.line_value == null ? null : String(row.line_value),
            oddsAmerican: row.odds_american,
            oddsDecimal: row.odds_decimal == null ? null : String(row.odds_decimal),
            impliedProbability: row.implied_probability == null ? null : String(row.implied_probability),
            rawJsonPresent: row.raw_json != null,
          })),
        });
      }
      const historical = s3PropsObjectStore(createStorageItS3Client(config), config.s3Bucket);
      const heapBefore = process.memoryUsage().heapUsed;
      const finalizeStarted = process.hrtime.bigint();
      const finalized = await finalizeHistoricalGame({
        game: GAME,
        requiredPullIds: required.map(String),
        pulls,
        observationStore: historical,
        researchStore: historical,
      });
      const finalizeMs = Number(process.hrtime.bigint() - finalizeStarted) / 1e6;
      expect(finalized.status).toBe('incomplete');
      expect(finalized.research).toBeNull();
      expect(finalized.observations).toBeGreaterThanOrEqual(5000);
      const observations = observationsFromPulls(930001, pulls);
      const movement = movementFor(observations, {
        gameId: 930001,
        playerId: 1,
        sportsbook: 'draftkings',
        propType: 'points',
        side: 'over',
        lineValue: 18.5,
        oddsAmerican: -110,
        oddsDecimal: 1.91,
      });
      expect(movement).not.toBeNull();
      const quick = quickBuildObservations(observations, {
        pullRunId: String(required[3]),
        gameId: 930001,
        sportsbook: 'draftkings',
        propTypes: ['points'],
      });
      expect(quick.length).toBeGreaterThan(0);
      expect(betWon('over', '18.5', 30)).toBe(true);
      expect(betWon('over', '18.5', 18.5)).toBe(false);
      const pointer = await readCurrentPointer(store, '930001');
      expect(pointer.ok).toBe(true);
      const sizeAfter = await pool.query<{ bytes: string; pull_runs: string; game_runs: string; attempts: string }>(
        `SELECT pg_database_size(current_database())::text AS bytes,
                pg_total_relation_size('raw.player_prop_pull_runs')::text AS pull_runs,
                pg_total_relation_size('raw.player_prop_game_runs')::text AS game_runs,
                pg_total_relation_size('raw.player_prop_daily_attempts')::text AS attempts`
      );
      const afterRelations = await pool.query<{ snapshots: string | null; closing: string | null; first_seen: string | null }>(
        `SELECT to_regclass('raw.player_prop_snapshots_v2')::text AS snapshots,
                to_regclass('research.prop_decision_lines')::text AS closing,
                to_regclass('research.prop_first_seen_lines')::text AS first_seen`
      );
      expect(afterRelations.rows[0]).toEqual(beforeRelations.rows[0]);
      expect(queries.some((sql) => /(?:from|into|update|join)\s+(?:raw\.player_prop_snapshots_v2|research\.prop_decision_lines|research\.prop_first_seen_lines)/i.test(sql))).toBe(false);
      const controlRows = await pool.query<{ runs: number }>(
        `SELECT count(*)::int AS runs FROM raw.player_prop_game_runs WHERE game_id = '930001'`
      );
      const archivedObjects = { observations: { objects: 0, bytes: 0 }, research: { objects: 0, bytes: 0 } };
      for (const [name, prefix] of [
        ['observations', 'historical-props/schema=props-observations.v1/game=930001/'],
        ['research', 'historical-props/schema=props-research.v1/game=930001/'],
      ] as const) {
        const listed = await createStorageItS3Client(config).send(new ListObjectsV2Command({ Bucket: config.s3Bucket, Prefix: prefix }));
        for (const item of listed.Contents ?? []) {
          archivedObjects[name].objects += 1;
          archivedObjects[name].bytes += item.Size ?? 0;
        }
      }
      console.info(JSON.stringify({
        observations: finalized.observations,
        closingRows: finalized.research?.closingCount,
        firstSeenRows: finalized.research?.firstSeenCount,
        unresolvedClosing: finalized.research?.unresolvedClosing.length,
        pulls: runs.rowCount,
        controlRows: controlRows.rows[0]?.runs,
        providerBytes: counts.providerBytes,
        s3Gets: counts.get,
        s3Puts: counts.put,
        s3Heads: 0,
        s3GetBytes: counts.getBytes,
        s3PutBytes: counts.putBytes,
        pullPuts: counts.pullPuts,
        pullPutBytes: counts.pullPutBytes,
        currentPuts: counts.currentPuts,
        currentPutBytes: counts.currentPutBytes,
        relationBytesBefore: {
          pullRuns: Number(sizeBefore.rows[0]?.pull_runs),
          gameRuns: Number(sizeBefore.rows[0]?.game_runs),
          attempts: Number(sizeBefore.rows[0]?.attempts),
        },
        relationBytesAfter: {
          pullRuns: Number(sizeAfter.rows[0]?.pull_runs),
          gameRuns: Number(sizeAfter.rows[0]?.game_runs),
          attempts: Number(sizeAfter.rows[0]?.attempts),
        },
        observationObjects: archivedObjects.observations.objects,
        observationBytes: archivedObjects.observations.bytes,
        researchObjects: archivedObjects.research.objects,
        researchBytes: archivedObjects.research.bytes,
        fetches,
        dbBytesBefore: Number(sizeBefore.rows[0]?.bytes),
        dbBytesAfter: Number(sizeAfter.rows[0]?.bytes),
        dbDelta: Number(sizeAfter.rows[0]?.bytes) - Number(sizeBefore.rows[0]?.bytes),
        controlBound: PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES,
        finalizeMs,
        readMs: null,
        elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
        heapBefore,
        heapAfter: process.memoryUsage().heapUsed,
        quickRows: quick.length,
      }));
    } finally {
      process.env.BDL_RATE_LIMIT_INTERVAL_MS = previous.interval;
      process.env.BDL_RATE_LIMIT_MAX_REQUESTS = previous.requests;
      process.env.BDL_RATE_LIMIT_BURST = previous.burst;
      process.env.BDL_RATE_LIMIT_MAX_RETRIES = previous.retries;
    }
  }, 180_000);

  it('publishes observation and research archives for a complete required-pull set', async () => {
    config = loadStorageItEnv(envFile);
    const completePool = new Pool({
      host: config.pgHost,
      port: config.pgPort,
      database: config.pgDatabase,
      user: config.pgUser,
      password: config.pgPassword,
      ssl: false,
      max: 2,
      connectionTimeoutMillis: 5000,
    });
    const previous = {
      interval: process.env.BDL_RATE_LIMIT_INTERVAL_MS,
      requests: process.env.BDL_RATE_LIMIT_MAX_REQUESTS,
      burst: process.env.BDL_RATE_LIMIT_BURST,
      retries: process.env.BDL_RATE_LIMIT_MAX_RETRIES,
    };
    process.env.BDL_RATE_LIMIT_INTERVAL_MS = '13000';
    process.env.BDL_RATE_LIMIT_MAX_REQUESTS = '1';
    process.env.BDL_RATE_LIMIT_BURST = '1';
    process.env.BDL_RATE_LIMIT_MAX_RETRIES = '0';
    try {
      await completePool.query('CREATE SCHEMA IF NOT EXISTS raw');
      await completePool.query('CREATE SCHEMA IF NOT EXISTS analytics');
      await completePool.query(`
        CREATE TABLE IF NOT EXISTS raw.player_prop_pull_runs (
          pull_run_id bigserial PRIMARY KEY,
          pulled_at timestamptz NOT NULL DEFAULT now(),
          provider text NOT NULL DEFAULT 'balldontlie',
          game_ids_queried text[],
          rows_returned integer,
          rows_stored integer,
          status text NOT NULL DEFAULT 'started',
          error_message text,
          metadata jsonb,
          completed_at timestamptz
        )
      `);
      await completePool.query(`
        CREATE TABLE IF NOT EXISTS raw.player_prop_game_runs (
          pull_run_id bigint NOT NULL REFERENCES raw.player_prop_pull_runs(pull_run_id),
          game_id text NOT NULL,
          status text NOT NULL DEFAULT 'started',
          rows_fetched integer NOT NULL DEFAULT 0,
          rows_stored integer NOT NULL DEFAULT 0,
          rows_archived integer NOT NULL DEFAULT 0,
          archive_object_count integer NOT NULL DEFAULT 0,
          archive_completed_at timestamptz,
          archive_status text NOT NULL DEFAULT 'pending',
          archive_error text,
          archive_key text,
          error_message text,
          provider_attempts integer NOT NULL DEFAULT 0,
          universe text,
          started_at timestamptz NOT NULL DEFAULT now(),
          completed_at timestamptz,
          updated_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (pull_run_id, game_id)
        )
      `);
      await completePool.query(`
        CREATE TABLE IF NOT EXISTS analytics.games (
          game_id text PRIMARY KEY,
          season text NOT NULL,
          start_time timestamptz,
          status text,
          home_team_id integer,
          away_team_id integer
        )
      `);
      await completePool.query(
        `INSERT INTO analytics.games (game_id, season, start_time, status, home_team_id, away_team_id)
         VALUES ('930002', '2026', '2026-12-16T23:00:00Z', 'Scheduled', 1, 2)
         ON CONFLICT (game_id) DO UPDATE SET status = 'Scheduled', start_time = EXCLUDED.start_time`
      );
      const counts = { get: 0, put: 0, getBytes: 0, putBytes: 0, providerBytes: 0, pullPuts: 0, pullPutBytes: 0, currentPuts: 0, currentPutBytes: 0 };
      const store = minioBoard(createStorageItS3Client(config), config.s3Bucket, counts);
      const env: LambdaEnv = {
        dbUrl: 'postgres://isolated',
        apiKey: 'not-used',
        preferredVendor: 'draftkings',
        storePropRawJson: true,
        propRawJsonSampleRate: 1,
        s3ArchiveEnabled: true,
        nbaDataBucket: config.s3Bucket,
        nbaRawPrefix: 'raw',
        awsRegion: 'us-east-1',
      };
      const record = { messageId: 'm10b-complete', attributes: { ApproximateReceiveCount: '1' } } as SQSRecord;
      const required: number[] = [];
      const schedule = [
        { observedAt: '2026-12-16T16:00:00.000Z', alternate: false },
        { observedAt: '2026-12-16T22:00:00.000Z', alternate: true },
      ];
      for (const slot of schedule) {
        const runId = await createPullRun(completePool, ['930002']);
        await createGameRun(completePool, runId, '930002');
        const rows: BdlPlayerPropRow[] = [{
          id: runId,
          game_id: 930002,
          player_id: 1,
          vendor: 'draftkings',
          prop_type: 'points',
          line_value: '18.5',
          market: { type: 'over_under', over_odds: -110, under_odds: -110 },
          updated_at: slot.observedAt,
        }];
        if (slot.alternate) {
          rows.push({
            id: runId + 1,
            game_id: 930002,
            player_id: 1,
            vendor: 'draftkings',
            prop_type: 'points',
            line_value: '24.5',
            market: { type: 'over_under', over_odds: -130, under_odds: 110 },
            updated_at: slot.observedAt,
          });
        }
        const outcome = await runS3CurrentPublication({
          pool: completePool,
          env,
          record,
          msg: { runId, gameId: '930002', bdlGameId: 930002, date: '2026-12-16' },
          deadlineMs: undefined,
          deps: {
            currentBoardStore: store,
            admit: async () => ({ mode: 'current_only', reason: 'isolated', pressure: 'ok', boundBytes: PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES, settle: async () => undefined }),
            fetchPlayerProps: (async () => ({
              rows,
              pages: [{ httpStatus: 200, payload: { data: rows, meta: { next_cursor: null } } }],
              observation: { requestStartedAt: new Date(slot.observedAt), responseReceivedAt: new Date(slot.observedAt), attempts: [{}] },
            })) as typeof fetchPlayerPropsForGame,
          },
        });
        expect(outcome.kind).toBe('success');
        required.push(runId);
      }
      await completePool.query(`UPDATE analytics.games SET status = 'Final' WHERE game_id = '930002'`);
      const runs = await completePool.query<{ pull_run_id: string; archive_key: string }>(
        `SELECT pull_run_id::text, archive_key FROM raw.player_prop_game_runs WHERE game_id = '930002' ORDER BY pull_run_id`
      );
      expect(runs.rows.map((row) => row.pull_run_id)).toEqual(required.map(String));
      const pulls: ArchivedPull[] = [];
      for (const run of runs.rows) {
        const verified = await verifyStoredArchive({ store, key: run.archive_key });
        expect(verified.ok).toBe(true);
        if (!verified.ok) continue;
        pulls.push({
          pullRunId: run.pull_run_id,
          coverage: 'archived',
          archiveKey: run.archive_key,
          observedAt: verified.envelope.observed_at ?? null,
          controllerEnqueuedAt: verified.envelope.controller_enqueued_at ?? null,
          observationClock: verified.envelope.observation_clock ?? null,
          rows: verified.envelope.rows.map((row) => ({
            playerId: Number(row.player_id),
            playerName: row.player_name,
            teamId: row.team_id == null ? null : Number(row.team_id),
            sportsbook: row.sportsbook,
            propType: row.prop_type,
            marketType: row.market_type,
            side: row.side,
            lineValue: row.line_value == null ? null : String(row.line_value),
            oddsAmerican: row.odds_american,
            oddsDecimal: row.odds_decimal == null ? null : String(row.odds_decimal),
            impliedProbability: row.implied_probability == null ? null : String(row.implied_probability),
            rawJsonPresent: row.raw_json != null,
          })),
        });
      }
      const historical = s3PropsObjectStore(createStorageItS3Client(config), config.s3Bucket);
      const finalized = await finalizeHistoricalGame({
        game: { gameId: '930002', season: '2026', startTime: '2026-12-16T23:00:00.000Z', status: 'Final' },
        requiredPullIds: required.map(String),
        pulls,
        observationStore: historical,
        researchStore: historical,
      });
      expect(finalized.status).toBe('complete');
      expect(finalized.research?.completeness).toBe('ambiguous');
      expect(finalized.research?.unresolvedClosing.length).toBeGreaterThan(0);
      const published = await readPublishedGame(historical, 930002);
      const movement = movementFor(published.rows, {
        gameId: 930002,
        playerId: 1,
        sportsbook: 'draftkings',
        propType: 'points',
        side: 'over',
        lineValue: 18.5,
        oddsAmerican: -110,
        oddsDecimal: 1.91,
      });
      expect(movement).not.toBeNull();
      const quick = quickBuildObservations(published.rows, {
        pullRunId: String(required[0]),
        gameId: 930002,
        sportsbook: 'draftkings',
        propTypes: ['points'],
      });
      expect(quick.length).toBeGreaterThan(0);
      const research = await readResearchArtifact(historical, '930002');
      expect(research.artifact.origin).toBe('derived');
      expect(research.artifact.provenance).toBe('verified_observations');
      expect(research.artifact.completeness).toBe('ambiguous');
      const present = await completePool.query<{ snapshots: string | null; closing: string | null; first_seen: string | null }>(
        `SELECT to_regclass('raw.player_prop_snapshots_v2')::text AS snapshots,
                to_regclass('research.prop_decision_lines')::text AS closing,
                to_regclass('research.prop_first_seen_lines')::text AS first_seen`
      );
      expect(present.rows[0]).toEqual({ snapshots: null, closing: null, first_seen: null });
      const pointer = await readCurrentPointer(store, '930002');
      expect(pointer.ok).toBe(true);
      expect(betWon('over', '18.5', 30)).toBe(true);
      const db = createStorageItPgClient(config);
      await db.connect();
      try {
        const discovered = await executeHistoricalFinalizer({
          query: db,
          archiveStore: { async get() { throw new Error('archived pulls are not reread after publication'); }, async putIfAbsent() { throw new Error('finalizer cannot write pull archives'); } },
          observationStore: historical,
          researchStore: historical,
          maxGames: 5,
        });
        expect(discovered.results.find((row) => row.gameId === '930002')?.status).toBe('already_finalized');
        const served = await serveFinalizedHistorical({ dateEt: '2026-12-16', gameId: '930002', marketType: 'all', side: 'all', limit: 10, offset: 0, store: historical });
        expect(served.selectedGame?.found).toBe(true);
        expect(served.unavailableGames).toBeUndefined();
        expect(served.sourceTable).toBe('s3.props_research');
        const before = await db.query<{ bytes: string }>(`SELECT pg_total_relation_size('raw.player_prop_game_runs')::text AS bytes`);
        await db.query(`UPDATE raw.player_prop_game_runs SET completed_at = now() - interval '40 days' WHERE game_id = '930002'`);
        const planned = await runPropsControlRetention({
          env: { PROPS_CONTROL_RETENTION: 'plan' } as unknown as NodeJS.ProcessEnv,
          query: (sql, params) => db.query(sql, params ? [...params] : undefined),
          finalizedGameIds: new Set(['930002']),
        });
        expect(planned.expired).toBe(0);
        expect(planned.eligible).toBeGreaterThan(0);
        const expired = await runPropsControlRetention({
          env: { PROPS_CONTROL_RETENTION: 'execute', PROPS_CONTROL_RETENTION_EXECUTE: 'authorized' } as unknown as NodeJS.ProcessEnv,
          query: (sql, params) => db.query(sql, params ? [...params] : undefined),
          finalizedGameIds: new Set(['930002']),
          archiveMetadata: async () => undefined,
        });
        expect(expired.expired).toBeGreaterThan(0);
        const after = await db.query<{ bytes: string }>(`SELECT pg_total_relation_size('raw.player_prop_game_runs')::text AS bytes`);
        const stillThere = await readResearchArtifact(historical, '930002');
        expect(stillThere.artifact.gameId).toBe('930002');
        const pointerBefore = await readCurrentPointer(store, '930002');
        expect(pointerBefore.ok).toBe(true);
        if (pointerBefore.ok) {
          const putsBefore = counts.put;
          const controlBefore = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM raw.player_prop_game_runs WHERE game_id = '930002'`);
          let replayFetches = 0;
          const replay = await runS3CurrentPublication({
            pool: completePool,
            env,
            record,
            msg: { runId: pointerBefore.pointer.pullRunId, gameId: '930002', bdlGameId: 930002, date: '2026-12-16' },
            deadlineMs: undefined,
            deps: {
              currentBoardStore: store,
              fetchPlayerProps: (async () => {
                replayFetches += 1;
                throw new Error('expired control replay fetched the provider');
              }) as typeof fetchPlayerPropsForGame,
            },
          });
          expect(replay.kind).toBe('success');
          expect(replayFetches).toBe(0);
          expect(counts.put).toBe(putsBefore);
          const controlAfter = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM raw.player_prop_game_runs WHERE game_id = '930002'`);
          expect(controlAfter.rows[0]?.n).toBe(controlBefore.rows[0]?.n);
          const pointerAfter = await readCurrentPointer(store, '930002');
          expect(pointerAfter.ok && pointerAfter.pointer.archiveKey).toBe(pointerBefore.pointer.archiveKey);
          expect(pointerAfter.ok && pointerAfter.pointer.envelopeChecksum).toBe(pointerBefore.pointer.envelopeChecksum);
          const older = required[0];
          if (older != null && older !== pointerBefore.pointer.pullRunId) {
            const olderReplay = await runS3CurrentPublication({
              pool: completePool,
              env,
              record,
              msg: { runId: older, gameId: '930002', bdlGameId: 930002, date: '2026-12-16' },
              deadlineMs: undefined,
              deps: {
                currentBoardStore: store,
                fetchPlayerProps: (async () => {
                  replayFetches += 1;
                  throw new Error('older expired delivery fetched the provider');
                }) as typeof fetchPlayerPropsForGame,
              },
            });
            expect(olderReplay.kind).toBe('success');
            expect(replayFetches).toBe(0);
            const pointerStayed = await readCurrentPointer(store, '930002');
            expect(pointerStayed.ok && pointerStayed.pointer.pullRunId).toBe(pointerBefore.pointer.pullRunId);
          }
        }
        console.log(JSON.stringify({
          finalizer: discovered.results.filter((row) => row.gameId === '930002'),
          controlEligible: planned.eligible,
          controlExpired: expired.expired,
          gameRunBytesBefore: before.rows[0]?.bytes,
          gameRunBytesAfter: after.rows[0]?.bytes,
        }));
      } finally {
        await db.end();
      }
    } finally {
      process.env.BDL_RATE_LIMIT_INTERVAL_MS = previous.interval;
      process.env.BDL_RATE_LIMIT_MAX_REQUESTS = previous.requests;
      process.env.BDL_RATE_LIMIT_BURST = previous.burst;
      process.env.BDL_RATE_LIMIT_MAX_RETRIES = previous.retries;
      await completePool.end();
    }
  }, 120_000);
});
