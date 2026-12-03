/**
 * One automatic recovery against the existing loopback Postgres and MinIO.
 * The database is court_context_r5c9c_it, created and dropped here.
 * court_context_storage_it is not modified. Archive objects are not deleted.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPgAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { S3AcqArchiveStore } from '@/lib/acquisition/s3-store';
import { loadStorageItEnv } from '@/lib/acquisition/storage-it';
import { admitPersistentWrite, MemoryStorageReservationStore } from '@/lib/ops/storage-admission';
import { statisticalRecoveryPhysicalBound } from '@/lib/ops/storage-growth-bounds';
import type { StatLine } from '../box-completeness';
import { BOUNDED_RECOVERY_TABLES, BOUNDED_RECOVERY_WRITER_ID, issueBoundedRecoveryGrant } from '../bounded-recovery';
import {
  AUTOMATIC_RECONCILIATION_LOCK_KEY,
  GAP_LOCK_SQL,
  GAP_UNLOCK_SQL,
  runAutomaticGapReconciliation,
  scheduledRecoveryEvent,
} from '../gap-reconciliation';
import {
  beginRecoveryCapture,
  createProductionRecoveryArchive,
  noteRecoveryResponse,
  setRecoveryArchiveResourcesForTests,
} from '../recovery-archive';
import { executeRecovery } from '../recovery-execute';
import type { ProviderGame } from '../recovery-select';

const GAME_ID = 21719021;
const DATABASE = 'court_context_r5c9c_it';
const envFile = path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
const config = loadStorageItEnv(envFile);
const migration = readFileSync(
  path.resolve(__dirname, '../../../db/schemas/MIGRATION_acquisition_requests.sql'),
  'utf8'
);

const SCHEMA = `
create schema raw;
create schema analytics;
create table raw.teams (id integer primary key, abbreviation text);
create table raw.games (
  id bigint primary key, date text, season integer, status text, period integer, time text,
  period_detail text, datetime timestamptz, postseason boolean,
  home_team_score integer, visitor_team_score integer, home_team jsonb, visitor_team jsonb
);
create table raw.players (
  id bigint primary key, first_name text, last_name text, position text, height text, weight text,
  jersey_number text, college text, country text, draft_year integer, draft_round integer,
  draft_number integer, team_id integer
);
create table raw.player_game_stats (
  id bigint primary key, min text, fgm integer, fga integer, fg_pct numeric,
  fg3m integer, fg3a integer, fg3_pct numeric, ftm integer, fta integer, ft_pct numeric,
  oreb integer, dreb integer, reb integer, ast integer, stl integer, blk integer,
  turnover integer, pf integer, pts integer, plus_minus integer,
  player_id bigint, team_id integer, game_id bigint, player jsonb, team jsonb, game jsonb
);
create table analytics.players (
  player_id text primary key, full_name text, first_name text, last_name text,
  position text, height text, weight text, updated_at timestamptz default now()
);
create table analytics.games (
  game_id text primary key, season text, start_time timestamptz, status text, season_phase text,
  season_phase_source text,
  home_team_id text, away_team_id text, home_score integer, away_score integer,
  venue text, updated_at timestamptz default now()
);
create index analytics_games_season_start_idx on analytics.games (season, start_time);
create table analytics.player_game_logs (
  game_id text not null, player_id text not null, team_id text, minutes text,
  points integer, rebounds integer, offensive_rebounds integer, defensive_rebounds integer,
  assists integer, steals integer, blocks integer, turnovers integer, personal_fouls integer,
  field_goals_made integer, field_goals_attempted integer,
  three_pointers_made integer, three_pointers_attempted integer,
  free_throws_made integer, free_throws_attempted integer, plus_minus integer,
  opponent_team_id text, is_home boolean, game_date date, season text, pra integer,
  updated_at timestamptz default now(),
  primary key (game_id, player_id)
);
create table analytics.team_game_stats (
  team_id text not null, game_id text not null, season text, game_date date,
  opponent_team_id text, is_home boolean,
  team_points numeric, team_rebounds numeric, team_assists numeric, team_steals numeric,
  team_blocks numeric, team_turnovers numeric, team_fgm numeric, team_fga numeric,
  team_3pm numeric, team_3pa numeric, team_ftm numeric, team_fta numeric,
  offensive_rebounds numeric, defensive_rebounds numeric,
  opponent_fgm numeric, opponent_fga numeric, opponent_3pm numeric, opponent_3pa numeric,
  opponent_ftm numeric, opponent_fta numeric, opponent_turnovers numeric,
  opponent_offensive_rebounds numeric, opponent_defensive_rebounds numeric,
  points_allowed numeric, result text, estimated_possessions numeric,
  offensive_rating numeric, defensive_rating numeric, pace numeric,
  efg_pct numeric, tov_pct numeric, orb_pct numeric,
  updated_at timestamptz default now(),
  primary key (team_id, game_id)
);
create table analytics.team_season_averages (
  team_id text not null, season text not null, games_played integer,
  avg_points numeric, avg_rebounds numeric, avg_assists numeric, avg_steals numeric,
  avg_blocks numeric, avg_turnovers numeric, avg_fgm numeric, avg_fga numeric,
  avg_3pm numeric, avg_3pa numeric, avg_ftm numeric, avg_fta numeric,
  avg_points_allowed numeric, wins integer, losses integer, home_wins integer,
  home_losses integer, away_wins integer, away_losses integer, win_pct numeric,
  avg_offensive_rating numeric, avg_defensive_rating numeric, avg_pace numeric,
  avg_efg_pct numeric, avg_tov_pct numeric, avg_orb_pct numeric,
  updated_at timestamptz default now(),
  primary key (team_id, season)
);
create table analytics.player_season_averages (
  player_id text not null, season text not null, games_played integer,
  pts_avg numeric, reb_avg numeric, ast_avg numeric, stl_avg numeric, blk_avg numeric,
  turnover_avg numeric, pra_avg numeric, fg_pct numeric, fg3_pct numeric, ft_pct numeric,
  updated_at timestamptz default now(),
  primary key (player_id, season)
);
`;

function assertLoopback(): void {
  if (config.pgHost !== '127.0.0.1' || config.pgPort !== 55432) {
    throw new Error('Refusing a database that is not the storage-it loopback');
  }
  if (!config.s3Endpoint.startsWith('http://127.0.0.1:9000')) {
    throw new Error('Refusing an archive endpoint that is not loopback MinIO');
  }
}

function adminPool(): Pool {
  return new Pool({
    host: config.pgHost,
    port: config.pgPort,
    user: config.pgUser,
    password: config.pgPassword,
    database: 'postgres',
    max: 1,
  });
}

function line(id: number, playerId: number, teamId: number): StatLine {
  const home = teamId === 10;
  const bump = home && playerId % 10 === 1;
  const fgm = bump ? 6 : 4;
  const fga = bump ? 10 : 8;
  const fg3m = bump ? 2 : 1;
  const fg3a = bump ? 4 : 3;
  const ftm = bump ? 2 : 1;
  return {
    id,
    player: { id: playerId, first_name: home ? 'Home' : 'Away', last_name: String(playerId) },
    team: { id: teamId },
    game: { id: GAME_ID },
    min: '18',
    fgm,
    fga,
    fg3m,
    fg3a,
    ftm,
    fta: 2,
    oreb: 1,
    dreb: 2,
    reb: 3,
    turnover: 1,
    pts: 2 * (fgm - fg3m) + 3 * fg3m + ftm,
    ast: 1,
    stl: 0,
    blk: 0,
    pf: 1,
    plus_minus: home ? 6 : -6,
  };
}

function box(): StatLine[] {
  const lines: StatLine[] = [];
  for (let player = 1; player <= 8; player += 1) {
    lines.push(line(GAME_ID * 100 + player, GAME_ID * 100 + player, 10));
    lines.push(line(GAME_ID * 100 + 50 + player, GAME_ID * 100 + 50 + player, 20));
  }
  return lines;
}

function providerGame(etDate: string): ProviderGame {
  return {
    id: GAME_ID,
    season: 2026,
    date: etDate,
    datetime: `${etDate}T17:00:00.000Z`,
    status: 'Final',
    home_team_score: 86,
    visitor_team_score: 80,
    home_team: { id: 10, abbreviation: 'ORL' },
    visitor_team: { id: 20, abbreviation: 'ATL' },
  };
}

let writer: Pool;
let store: S3AcqArchiveStore;

beforeAll(async () => {
  assertLoopback();
  const admin = adminPool();
  try {
    await admin.query(`
      do $$ begin
        create role court_context_ingestion nologin;
      exception when duplicate_object then null;
      end $$;
    `);
    await admin.query(`drop database if exists ${DATABASE}`);
    await admin.query(`create database ${DATABASE}`);
  } finally {
    await admin.end();
  }
  writer = new Pool({
    host: config.pgHost,
    port: config.pgPort,
    user: config.pgUser,
    password: config.pgPassword,
    database: DATABASE,
    max: 4,
    options: '-c role=court_context_ingestion',
  });
  const owner = new Pool({
    host: config.pgHost,
    port: config.pgPort,
    user: config.pgUser,
    password: config.pgPassword,
    database: DATABASE,
    max: 1,
  });
  try {
    await owner.query(SCHEMA);
    await owner.query(migration);
    await owner.query(`
      grant usage on schema raw, analytics to court_context_ingestion;
      grant all on all tables in schema raw, analytics to court_context_ingestion;
      insert into raw.teams (id, abbreviation) values (10, 'ORL'), (20, 'ATL');
      insert into analytics.games (game_id, season, start_time, status, season_phase, home_team_id, away_team_id)
      values ('${GAME_ID}', '2026', now() - interval '5 days', 'Final', 'REGULAR', '10', '20');
    `);
  } finally {
    await owner.end();
  }
  store = new S3AcqArchiveStore({
    bucket: config.s3Bucket,
    client: new S3Client({
      region: 'us-east-1',
      endpoint: config.s3Endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: config.s3AccessKeyId, secretAccessKey: config.s3SecretAccessKey },
    }),
  });
  setRecoveryArchiveResourcesForTests({
    store,
    ledger: createPgAcqLedgerWriter({
      query: async (sql, params) => {
        const result = await writer.query(sql, params);
        return { rowCount: result.rowCount };
      },
    }),
  });
}, 30_000);

afterAll(async () => {
  setRecoveryArchiveResourcesForTests(null);
  if (writer) await writer.end();
  const admin = adminPool();
  try {
    await admin.query(`drop database if exists ${DATABASE}`);
  } finally {
    await admin.end();
  }
});

it('recovers one incomplete game through archive, the restricted role, and a settled reservation', async () => {
  const login = await writer.query<{ login: string }>('select current_user as login');
  expect(login.rows[0].login).toBe('court_context_ingestion');
  const dated = await writer.query<{ et_date: string }>(
    `select to_char(timezone('America/New_York', start_time), 'YYYY-MM-DD') as et_date
     from analytics.games where game_id = $1`,
    [String(GAME_ID)]
  );
  const etDate = dated.rows[0].et_date;
  const game = providerGame(etDate);
  const lines = box();
  const reservations = new MemoryStorageReservationStore();
  const observedAt = new Date(Date.now() - 5_000).toISOString();
  const measurement = {
    clusterBytes: 1_000_000,
    measuredAt: observedAt,
    source: 'storage-it',
    valid: true,
    complete: true,
    databaseObservedAt: observedAt,
  };
  const session = await writer.connect();
  try {
    const locked = await session.query<{ locked: boolean }>(GAP_LOCK_SQL, [AUTOMATIC_RECONCILIATION_LOCK_KEY]);
    expect(locked.rows[0].locked).toBe(true);
    const other = await writer.connect();
    try {
      const busy = await other.query<{ locked: boolean }>(GAP_LOCK_SQL, [AUTOMATIC_RECONCILIATION_LOCK_KEY]);
      expect(busy.rows[0].locked).toBe(false);
    } finally {
      other.release();
    }
    const env = { INGESTION_SEASON_START_YEAR: '2026', NBA_DATA_BUCKET: config.s3Bucket };
    const report = await runAutomaticGapReconciliation({
      env,
      seasonStartYear: 2026,
      regularSeasonOpen: '2026-10-20',
      nowMs: Date.now(),
      deadlineMs: Date.now() + 120_000,
      query: async (sql, values) => {
        const queried = await session.query(sql, values ? [...values] : []);
        return { rows: queried.rows as Array<Record<string, unknown>> };
      },
      tryLock: async () => true,
      unlock: async () => {
        await session.query(GAP_UNLOCK_SQL, [AUTOMATIC_RECONCILIATION_LOCK_KEY]);
      },
      preflight: async () => ({ games: [game], pages: 1 }),
      recover: async (plan) => {
        const bound = statisticalRecoveryPhysicalBound(plan.gameIds.length);
        const admission = await admitPersistentWrite({
          writerId: BOUNDED_RECOVERY_WRITER_ID,
          kind: 'bounded_statistical_recovery',
          invocationId: 'r5c9c-gap-reconciliation',
          now: new Date().toISOString(),
          measurement,
          physicalGrowthBoundBytes: bound,
          tables: BOUNDED_RECOVERY_TABLES,
          reservations,
          payload: { estimatedPayloadBytes: bound },
        });
        if (!admission.allowed) {
          return { statusCode: 200, body: { storageDenied: true, writesCommitted: false, admissionReason: admission.reason } };
        }
        beginRecoveryCapture('r5c9c-gap-reconciliation');
        const archive = createProductionRecoveryArchive({ env, openLedger: () => createPgAcqLedgerWriter({
          query: async () => ({ rowCount: null }),
        }) });
        process.env.SUPABASE_DB_URL = `postgresql://${encodeURIComponent(config.pgUser)}:${encodeURIComponent(config.pgPassword)}@127.0.0.1:55432/${DATABASE}`;
        process.env.DATA_MODE = 'replay';
        process.env.OFFSEASON_MODE = '1';
        process.env.CRON_DRY_RUN = '1';
        const { nightlyRecoveryUpserts } = await import('../index');
        const result = await executeRecovery({
          event: scheduledRecoveryEvent(plan),
          env,
          maxRetries: 0,
          requestDelayMs: 0,
          baseUrl: 'https://api.balldontlie.io/v1',
          fetchPage: async (url) => {
            const startedAt = new Date();
            const stats = url.includes('/stats');
            const response = new Response(JSON.stringify({ data: stats ? lines : [game], meta: { next_cursor: null } }), {
              status: 200,
            });
            await noteRecoveryResponse(url, response, startedAt);
            return response;
          },
          sleep: async () => {},
          connect: () => writer.connect(),
          upserts: nightlyRecoveryUpserts,
          grant: issueBoundedRecoveryGrant(plan, 'scheduled_reconciliation'),
          archive: archive ?? undefined,
        });
        if (result.writesCommitted === true) {
          await admission.settle({ databaseObservedAt: new Date().toISOString() });
        }
        return { statusCode: 200, body: { ...result, reservationReleased: result.writesCommitted !== true } };
      },
    });
    expect(report.outcome).toBe('recovered');
    expect(report.recoveredGameIds).toEqual([GAME_ID]);
    expect(report.success).toBe(true);
  } finally {
    session.release();
  }

  const logs = await writer.query<{ n: number }>('select count(*)::int as n from analytics.player_game_logs');
  const teams = await writer.query<{ n: number }>('select count(*)::int as n from analytics.team_game_stats');
  const archived = await writer.query<{ n: number; key: string }>(
    `select count(*)::int as n, min(s3_key) as key from raw.acquisition_requests where archive_status = 'archived'`
  );
  expect(logs.rows[0].n).toBe(16);
  expect(teams.rows[0].n).toBe(2);
  expect(archived.rows[0].n).toBeGreaterThan(0);
  const head = await store.head(archived.rows[0].key);
  expect(head?.metadata['body-sha256']).toMatch(/^[0-9a-f]{64}$/);
  const ledger = await reservations.readLedger();
  expect(ledger.ledger.active['r5c9c-gap-reconciliation']).toBeUndefined();
  expect(ledger.ledger.settled['r5c9c-gap-reconciliation']).toBeDefined();

  const requestsBefore = archived.rows[0].n;
  const again = await runAutomaticGapReconciliation({
    env: { INGESTION_SEASON_START_YEAR: '2026' },
    seasonStartYear: 2026,
    regularSeasonOpen: '2026-10-20',
    nowMs: Date.now(),
    query: async (sql, values) => {
      const queried = await writer.query(sql, values ? [...values] : []);
      return { rows: queried.rows as Array<Record<string, unknown>> };
    },
    tryLock: async () => true,
    unlock: async () => {},
    preflight: async () => {
      throw new Error('complete game must not be fetched');
    },
    recover: async () => {
      throw new Error('complete game must not be written');
    },
  });
  expect(again.outcome).toBe('no_incomplete_games');
  const logsAfter = await writer.query<{ n: number }>('select count(*)::int as n from analytics.player_game_logs');
  const requestsAfter = await writer.query<{ n: number }>(
    `select count(*)::int as n from raw.acquisition_requests`
  );
  expect(logsAfter.rows[0].n).toBe(16);
  expect(requestsAfter.rows[0].n).toBe(requestsBefore);
}, 60_000);
