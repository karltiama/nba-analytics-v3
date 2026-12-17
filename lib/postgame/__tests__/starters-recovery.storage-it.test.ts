/**
 * M.0B certification on the isolated storage-it environment: PostgreSQL 17 + S3-compatible
 * archive (scripts/storage-it.sh: loopback Postgres :55432 and MinIO :9000).
 *
 *   scripts/storage-it.sh start
 *   COURT_CONTEXT_STORAGE_IT=1 npx vitest run lib/postgame/__tests__/starters-recovery.storage-it.test.ts
 *
 * Uses the production DDL for analytics.game_starters (db/schemas/MIGRATION_game_starters.sql),
 * the M.0B grant migration file verbatim, and a real court_context_ingestion LOGIN with a
 * random per-run password. analytics.games/teams/players/player_provider_ids are minimal
 * fixtures with the production column types the recovery path reads.
 *
 * Measurements are written to COURT_CONTEXT_M0B_MEASUREMENTS_OUT
 * (default reports/trial/m0b-starters-storage-it.json). Lineup payloads are synthetic, shaped
 * like BDL /nba/v1/lineups rows (23 rows per game, the 2025 characterization mean).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AcqArchiveStore } from '@/lib/acquisition/archive';
import { captureFetch } from '@/lib/acquisition/capture';
import { S3AcqArchiveStore } from '@/lib/acquisition/s3-store';
import {
  createStorageItPgClient,
  ensureStorageItBucket,
  ensureStorageItSchema,
  loadStorageItEnv,
  type StorageItConfig,
} from '@/lib/acquisition/storage-it';
import { loadPartialIdentityIndex, type SqlQuery } from '@/lib/identity/player-identity-store';
import { createClusterMeasurementPgLeasor } from '@/lib/ops/cluster-measurement-pg';
import { MemoryStorageReservationStore, storageWriteCeiling } from '@/lib/ops/storage-admission';
import { entityIdForBdlPlayer } from '@/lib/roster/player-entity-backfill';
import { startersRecoveryPhysicalBound, startersRecoveryWorstBytes } from '../starters-recovery-bounds';
import {
  buildStartersRecoveryPlan,
  measureStartersRecoveryCluster,
  restoreStarterRowsFromArchive,
  runStartersRecovery,
  verifyRecoveredGame,
  type AcquiredLineups,
  type StartersRecoveryPorts,
  type StartersRecoverySql,
  type StartersRecoverySummary,
} from '../starters-recovery';

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1';
const service = enabled ? describe : describe.skip;
const envFile =
  process.env.COURT_CONTEXT_STORAGE_IT_ENV ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
const repoRoot = path.resolve(__dirname, '../../..');
const measurementsOut =
  process.env.COURT_CONTEXT_M0B_MEASUREMENTS_OUT ?? path.join(repoRoot, 'reports/trial/m0b-starters-storage-it.json');

const HOME = '9001';
const AWAY = '9002';
const HOME_IDS = ['700001', '700002', '700003', '700004', '700005'];
const AWAY_IDS = ['700011', '700012', '700013', '700014', '700015'];
const BENCH_IDS = Array.from({ length: 13 }, (_, i) => String(700101 + i));
const ALL_TEST_PLAYERS = [...HOME_IDS, ...AWAY_IDS, ...BENCH_IDS, '700099'];
const SEED_GAMES = 1_441; // production today: 1,441 games / 14,410 rows
const SEED_PLAYERS = Array.from({ length: 400 }, (_, i) => String(710000 + i));
const ACQ_PREFIX = 'raw/source=balldontlie/league=nba/season=2026/entity=acq_lineups/';
let gameSeq = 0;

/** Test games are 1846xxxx (season 2026); the seed population is 1746xxxx (season 2025). */
function nextGameId(): string {
  gameSeq += 1;
  return String(18_460_000 + gameSeq);
}

const ANALYTICS_FIXTURE_DDL = `
  create schema if not exists analytics;
  create table if not exists analytics.teams (team_id text primary key);
  create table if not exists analytics.player_entities (player_entity_id uuid primary key);
  create table if not exists analytics.players (
    player_id text primary key,
    player_entity_id uuid references analytics.player_entities(player_entity_id)
  );
  create table if not exists analytics.player_provider_ids (
    player_entity_id uuid not null references analytics.player_entities(player_entity_id) on delete cascade,
    provider text not null,
    provider_player_id text not null,
    constraint analytics_player_provider_ids_uniq unique (provider, provider_player_id)
  );
  create table if not exists analytics.games (
    game_id text primary key,
    season text not null,
    start_time timestamptz,
    status text,
    home_team_id text not null references analytics.teams(team_id),
    away_team_id text not null references analytics.teams(team_id),
    constraint analytics_games_home_away_check check (home_team_id <> away_team_id)
  );
`;

function bdlRow(gameId: string, playerId: string, teamId: string, starter: boolean, position: string) {
  return {
    id: Number(`${gameId.slice(-4)}${playerId.slice(-3)}`),
    game_id: Number(gameId),
    starter,
    position,
    player: {
      id: Number(playerId),
      first_name: 'Firstname',
      last_name: `Lastname${playerId.slice(-3)}`,
      position,
      height: '6-7',
      weight: '220',
      jersey_number: playerId.slice(-2),
      college: 'Some University',
      country: 'USA',
      draft_year: 2019,
      draft_round: 1,
      draft_number: 12,
      team_id: 9999,
    },
    team: {
      id: Number(teamId),
      conference: 'East',
      division: 'Central',
      city: teamId === HOME ? 'Home City' : 'Away City',
      name: teamId === HOME ? 'Homers' : 'Visitors',
      full_name: teamId === HOME ? 'Home City Homers' : 'Away City Visitors',
      abbreviation: teamId === HOME ? 'HOM' : 'AWY',
    },
  };
}

function lineupPayload(gameId: string, opts: { home?: string[]; away?: string[]; rowGameId?: string } = {}) {
  const home = opts.home ?? HOME_IDS;
  const away = opts.away ?? AWAY_IDS;
  const pos = ['G', 'G', 'F', 'F', 'C'];
  const g = opts.rowGameId ?? gameId;
  return {
    data: [
      ...home.map((id, i) => bdlRow(g, id, HOME, true, pos[i] ?? 'F')),
      ...away.map((id, i) => bdlRow(g, id, AWAY, true, pos[i] ?? 'F')),
      ...BENCH_IDS.map((id, i) => bdlRow(g, id, i % 2 === 0 ? HOME : AWAY, false, '')),
    ],
    meta: { per_page: 100 },
  };
}

async function ok200(payload: unknown, gameId: string): Promise<AcquiredLineups> {
  const body = JSON.stringify(payload);
  const capture = await captureFetch({
    url: `https://api.balldontlie.io/nba/v1/lineups?game_ids[]=${gameId}`,
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  return { httpStatus: 200, capture };
}

function provider(respond: (gameId: string) => Promise<AcquiredLineups> | AcquiredLineups, barrier?: Promise<void>) {
  const calls: string[] = [];
  const acquireLineups: StartersRecoveryPorts['acquireLineups'] = async (gameId, hooks) => {
    hooks.beforeHttpAttempt();
    calls.push(gameId);
    if (barrier) await barrier;
    return respond(gameId);
  };
  return { calls, acquireLineups };
}

service('M.0B starters recovery on isolated PostgreSQL 17 + S3', () => {
  let config: StorageItConfig;
  let owner: pg.Client;
  let s3: S3Client;
  let store: S3AcqArchiveStore;
  let measurePool: pg.Pool;
  const ingestionPassword = randomBytes(24).toString('hex');
  const openClients: pg.Client[] = [];
  /** Logical bytes Postgres returned to the recovery client (JSON of result rows), per run. */
  let returnedBytes = 0;
  const tally = <T>(rows: T[]): T[] => {
    returnedBytes += Buffer.byteLength(JSON.stringify(rows));
    return rows;
  };
  const measurements: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    kind: 'storage-it measured (isolated PostgreSQL 17 + S3-compatible store); payloads synthetic',
    seed: { games: SEED_GAMES, rows: SEED_GAMES * 10 },
  };

  async function ingestion(): Promise<pg.Client> {
    const c = new pg.Client({
      host: config.pgHost,
      port: config.pgPort,
      database: config.pgDatabase,
      user: 'court_context_ingestion',
      password: ingestionPassword,
      ssl: false,
    });
    await c.connect();
    openClients.push(c);
    return c;
  }

  function sqlFor(client: pg.Client, hooks: { afterInsert?: () => void } = {}): StartersRecoverySql {
    return {
      query: async (text, params) => {
        const r = await client.query(text, params);
        return { rows: tally(r.rows), rowCount: r.rowCount };
      },
      writeQuery: async (text, params) => {
        const r = await client.query(text, params);
        if (/insert into analytics\.game_starters/.test(text)) hooks.afterInsert?.();
        return { rows: tally(r.rows), rowCount: r.rowCount };
      },
      beginWrite: async () => void (await client.query('begin')),
      commitWrite: async () => void (await client.query('commit')),
      rollbackWrite: async () => void (await client.query('rollback')),
    };
  }

  function portsFor(client: pg.Client, over: Partial<StartersRecoveryPorts> = {}): StartersRecoveryPorts {
    const q: SqlQuery = async (text, params) => {
      const r = await client.query(text, params);
      return { ...r, rows: tally(r.rows) };
    };
    return {
      sql: sqlFor(client),
      archiveStore: store,
      reservations: new MemoryStorageReservationStore(),
      measure: () => measureStartersRecoveryCluster(createClusterMeasurementPgLeasor(measurePool), () => new Date()),
      resolveIdentityIndex: (ids) => loadPartialIdentityIndex(q, 'balldontlie', ids),
      apiKey: null,
      now: () => new Date(),
      ...over,
    };
  }

  /** The operator flow: dry run, read its token, execute with exactly that token. */
  async function authorize(client: pg.Client, ids: string[], over: Partial<Parameters<typeof buildStartersRecoveryPlan>[0]> = {}) {
    const dry = buildStartersRecoveryPlan({ execute: false, acknowledged: false, gameIds: ids, archiveTarget: config.s3Bucket, ...over });
    const preview = await runStartersRecovery(dry, portsFor(client));
    const plan = buildStartersRecoveryPlan({
      execute: true,
      acknowledged: true,
      authorizeToken: preview.authorization,
      gameIds: ids,
      archiveTarget: config.s3Bucket,
      pullRunId: `it-${randomUUID()}`,
      ...over,
    });
    return { preview, plan };
  }

  async function addGames(ids: string[], over: { season?: string; status?: string } = {}) {
    for (const [i, id] of ids.entries()) {
      await owner.query(
        `insert into analytics.games (game_id, season, start_time, status, home_team_id, away_team_id)
         values ($1, $2, $3::timestamptz, $4, $5, $6)`,
        [id, over.season ?? '2026', new Date(Date.parse('2026-11-05T23:30:00Z') + i * 60_000).toISOString(), over.status ?? 'Final', HOME, AWAY]
      );
    }
  }

  async function startersFor(ids: string[]) {
    return (
      await owner.query<{ game_id: string; team_id: string; player_id: string; season: string; source: string; updated_at: string }>(
        `select game_id, team_id, player_id, season, source, updated_at::text from analytics.game_starters
          where game_id = any($1::text[]) order by game_id, team_id, player_id`,
        [ids]
      )
    ).rows;
  }

  async function relationBytes(): Promise<number> {
    return Number((await owner.query<{ n: string }>(`select pg_total_relation_size('analytics.game_starters')::text as n`)).rows[0]!.n);
  }

  async function acqObjectCount(): Promise<number> {
    let count = 0;
    let token: string | undefined;
    do {
      const r = await s3.send(new ListObjectsV2Command({ Bucket: config.s3Bucket, Prefix: ACQ_PREFIX, ContinuationToken: token }));
      count += r.KeyCount ?? 0;
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return count;
  }

  beforeAll(async () => {
    config = loadStorageItEnv(envFile);
    await ensureStorageItSchema(config, repoRoot);
    s3 = await ensureStorageItBucket(config);
    store = new S3AcqArchiveStore({ bucket: config.s3Bucket, client: s3 });
    owner = createStorageItPgClient(config, 'owner');
    await owner.connect();

    await owner.query(ANALYTICS_FIXTURE_DDL);
    await owner.query(readFileSync(path.join(repoRoot, 'db/schemas/MIGRATION_game_starters.sql'), 'utf8'));
    await owner.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'court_context_website') then
          create role court_context_website nologin;
        end if;
        if not exists (select 1 from pg_roles where rolname = 'court_context_ingestion') then
          create role court_context_ingestion login nosuperuser nocreatedb nocreaterole nobypassrls noinherit noreplication;
        end if;
      end $$;
    `);
    await owner.query(`select set_config('m0b.ingestion_password', $1, false)`, [ingestionPassword]);
    await owner.query(`do $$ begin execute format('alter role court_context_ingestion password %L', current_setting('m0b.ingestion_password')); end $$`);
    await owner.query(`select set_config('m0b.ingestion_password', '', false)`);
    // Production today: website reads starters; ingestion has nothing on the recovery tables.
    await owner.query(`
      grant usage on schema analytics to court_context_website;
      grant select on table analytics.game_starters to court_context_website;
      revoke all on table analytics.game_starters, analytics.games, analytics.players, analytics.player_provider_ids from court_context_ingestion;
      revoke all on schema analytics from court_context_ingestion;
    `);

    // Fresh fixture rows for this run (owner only; the recovery role cannot delete).
    await owner.query(`delete from analytics.game_starters where game_id like '1846%' or game_id like '1746%'`);
    await owner.query(`delete from analytics.games where game_id like '1846%' or game_id like '1746%'`);
    await owner.query(`insert into analytics.teams (team_id) values ($1), ($2) on conflict do nothing`, [HOME, AWAY]);
    for (const id of [...ALL_TEST_PLAYERS, ...SEED_PLAYERS]) {
      const entity = entityIdForBdlPlayer(id);
      await owner.query(`insert into analytics.player_entities (player_entity_id) values ($1) on conflict do nothing`, [entity]);
      await owner.query(`insert into analytics.players (player_id, player_entity_id) values ($1, $2) on conflict do nothing`, [id, entity]);
      if (id !== '700099') {
        await owner.query(
          `insert into analytics.player_provider_ids (player_entity_id, provider, provider_player_id) values ($1, 'balldontlie', $2) on conflict do nothing`,
          [entity, id]
        );
      }
    }
    // Realistic size: the production row count of certified starters. VACUUM FULL packs the
    // table tightly so new rows cannot reuse space left by earlier runs: growth is measured
    // at its worst case on every run, not only on a fresh cluster.
    await owner.query(
      `insert into analytics.games (game_id, season, start_time, status, home_team_id, away_team_id)
       select (17460000 + g)::text, '2025', timestamptz '2025-10-21 23:00Z' + g * interval '3 hours', 'Final', $1, $2
         from generate_series(1, $3::int) g`,
      [HOME, AWAY, SEED_GAMES]
    );
    await owner.query(
      `insert into analytics.game_starters (game_id, team_id, player_id, position, season, source)
       select (17460000 + g)::text, case when s <= 5 then $1 else $2 end,
              (710000 + ((g * 10 + s) % 400))::text, 'F', '2025', 'bdl_lineups_archive_2025'
         from generate_series(1, $3::int) g, generate_series(1, 10) s`,
      [HOME, AWAY, SEED_GAMES]
    );
    await owner.query('vacuum full analytics.game_starters');
    await owner.query('analyze analytics.game_starters');

    measurePool = new pg.Pool({
      host: config.pgHost,
      port: config.pgPort,
      database: config.pgDatabase,
      user: 'court_context_ingestion',
      password: ingestionPassword,
      ssl: false,
      max: 1,
    });
  }, 180_000);

  afterAll(async () => {
    for (const c of openClients) await c.end().catch(() => undefined);
    await measurePool?.end().catch(() => undefined);
    await owner?.end().catch(() => undefined);
    mkdirSync(path.dirname(measurementsOut), { recursive: true });
    writeFileSync(measurementsOut, JSON.stringify(measurements, null, 2) + '\n');
    console.log(`m0b measurements: ${measurementsOut}`);
    console.log(JSON.stringify(measurements));
  });

  it('restricted role can neither read nor write starters before the grant migration', async () => {
    const ing = await ingestion();
    const id = nextGameId();
    await addGames([id]);
    const plan = buildStartersRecoveryPlan({ execute: false, acknowledged: false, gameIds: [id] });
    await expect(runStartersRecovery(plan, portsFor(ing))).rejects.toThrow(/lacks SELECT/);
    // Without schema USAGE the probe itself is denied; the run still stops before reading any game.
    await expect(
      ing.query(`insert into analytics.game_starters (game_id, team_id, player_id, season, source) values ($1, $2, '700001', '2026', 'x')`, [id, HOME])
    ).rejects.toThrow(/permission denied/);
  });

  it('applies the grant migration idempotently, insert-only for ingestion and SELECT-only for website', async () => {
    const migration = readFileSync(path.join(repoRoot, 'db/schemas/MIGRATION_game_starters_ingestion_grants.sql'), 'utf8');
    await owner.query(migration);
    await owner.query(migration);

    const ing = await ingestion();
    const id = nextGameId();
    await addGames([id]);
    await ing.query('begin');
    await ing.query(`insert into analytics.game_starters (game_id, team_id, player_id, season, source) values ($1, $2, '700001', '2026', 'probe')`, [id, HOME]);
    await ing.query('rollback');
    for (const stmt of [
      `update analytics.game_starters set source = 'x' where game_id = '${id}'`,
      `delete from analytics.game_starters where game_id = '${id}'`,
      `truncate analytics.game_starters`,
    ]) {
      await expect(ing.query(stmt)).rejects.toThrow(/permission denied/);
    }
    const privileged = await ing.query(`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`);
    expect(privileged.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

    await owner.query('set role court_context_website');
    try {
      await expect(owner.query(`select count(*) from analytics.game_starters`)).resolves.toBeDefined();
      await expect(
        owner.query(`insert into analytics.game_starters (game_id, team_id, player_id, season, source) values ($1, $2, '700001', '2026', 'x')`, [id, HOME])
      ).rejects.toThrow(/permission denied/);
    } finally {
      await owner.query('reset role');
    }
  });

  it('dry run is plan-only against the real database: no provider call, no archive object, no row', async () => {
    const ing = await ingestion();
    const id = nextGameId();
    await addGames([id]);
    const before = await acqObjectCount();
    const p = provider((g) => ok200(lineupPayload(g), g));
    const plan = buildStartersRecoveryPlan({ execute: false, acknowledged: false, gameIds: [id], archiveTarget: config.s3Bucket });
    returnedBytes = 0;
    const summary = await runStartersRecovery(plan, portsFor(ing, { acquireLineups: p.acquireLineups }));
    const dryReturned = returnedBytes;
    expect(summary.outcomes[0]).toMatchObject({ action: 'planned' });
    expect(summary.admission).toMatchObject({ evaluated: true, allowed: true, reservation: 'preview_only', measurementSource: 'starters-recovery:pg_database' });
    expect(summary.writer).toEqual({ currentUser: 'court_context_ingestion', sessionUser: 'court_context_ingestion' });
    expect(p.calls).toHaveLength(0);
    expect(await acqObjectCount()).toBe(before);
    expect(await startersFor([id])).toHaveLength(0);
    measurements.dryRun = { queries: summary.metrics.queries, runtimeMs: summary.metrics.runtimeMs, providerCalls: 0, databaseReturnedBytes: dryReturned };
  });

  it('writes one certified game through the restricted role after a verified archive, and the archive restores the same rows', async () => {
    const ing = await ingestion();
    const id = nextGameId();
    await addGames([id]);
    const { plan } = await authorize(ing, [id], { maxGames: 1, maxProviderCalls: 1 });
    const beforeBytes = await relationBytes();
    const p = provider((g) => ok200(lineupPayload(g), g));
    returnedBytes = 0;
    const summary = await runStartersRecovery(plan, portsFor(ing, { acquireLineups: p.acquireLineups }));
    const oneGameReturned = returnedBytes;
    const afterBytes = await relationBytes();

    const o = summary.outcomes[0]!;
    expect(o).toMatchObject({ action: 'ready_written', rowsWritten: 10, archiveStatus: 'ARCHIVED', providerCalls: 1 });
    expect(o.archiveKey!.startsWith(ACQ_PREFIX)).toBe(true);
    expect(summary.admission.reservation).toBe('settled');

    const rows = await startersFor([id]);
    expect(rows).toHaveLength(10);
    expect(rows.filter((r) => r.team_id === HOME)).toHaveLength(5);
    expect(rows.filter((r) => r.team_id === AWAY)).toHaveLength(5);
    expect(new Set(rows.map((r) => `${r.season}|${r.source}`))).toEqual(new Set(['2026|bdl_lineups_api_2026']));

    const head = await store.head(o.archiveKey!);
    expect(head?.metadata['body-sha256']).toBe(o.bodySha256);
    const q: SqlQuery = async (text, params) => ing.query(text, params);
    const restored = await restoreStarterRowsFromArchive({
      store,
      key: o.archiveKey!,
      expectedBodySha256: o.bodySha256!,
      game: { gameId: id, season: '2026', homeTeamId: HOME, awayTeamId: AWAY },
      identityIndex: await loadPartialIdentityIndex(q, 'balldontlie', [...HOME_IDS, ...AWAY_IDS]),
      observedAt: new Date().toISOString(),
    });
    expect(restored.map((r) => `${r.teamId}|${r.playerId}`).sort()).toEqual(rows.map((r) => `${r.team_id}|${r.player_id}`).sort());

    // The canary verifier, read-only as the restricted role against Postgres and the S3 store.
    await ing.query('begin read only');
    const readOnly: StartersRecoverySql['query'] = async (text, params) => {
      const r = await ing.query(text, params);
      return { rows: r.rows, rowCount: r.rowCount };
    };
    const verified = await verifyRecoveredGame({
      query: readOnly,
      store,
      gameId: id,
      archiveKey: o.archiveKey!,
      bodySha256: o.bodySha256!,
      resolveIdentityIndex: (ids) => loadPartialIdentityIndex(q, 'balldontlie', ids),
      now: () => new Date(),
    });
    const wrongSha = await verifyRecoveredGame({
      query: readOnly,
      store,
      gameId: id,
      archiveKey: o.archiveKey!,
      bodySha256: '0'.repeat(64),
      resolveIdentityIndex: (ids) => loadPartialIdentityIndex(q, 'balldontlie', ids),
      now: () => new Date(),
    });
    await ing.query('rollback');
    expect(verified).toMatchObject({ ok: true });
    expect(wrongSha.ok).toBe(false);

    measurements.oneGame = {
      relationGrowthBytes: afterBytes - beforeBytes,
      worstBytesBound: startersRecoveryWorstBytes(1),
      reservationBytes: startersRecoveryPhysicalBound(1),
      archiveGzipBytes: summary.metrics.archiveGzipBytes,
      providerPayloadBytes: summary.metrics.providerPayloadBytes,
      providerCalls: summary.providerCalls,
      queries: summary.metrics.queries,
      runtimeMs: summary.metrics.runtimeMs,
      postWriteClusterDeltaBytes: summary.metrics.postWriteClusterDeltaBytes,
      databaseReturnedBytes: oneGameReturned,
      archiveKey: o.archiveKey,
    };
    expect(afterBytes - beforeBytes).toBeLessThanOrEqual(startersRecoveryWorstBytes(1));
  });

  it('reruns idempotently: skip_complete, zero provider calls, rows untouched', async () => {
    const ing = await ingestion();
    const id = nextGameId();
    await addGames([id]);
    const first = await authorize(ing, [id]);
    const p = provider((g) => ok200(lineupPayload(g), g));
    await runStartersRecovery(first.plan, portsFor(ing, { acquireLineups: p.acquireLineups }));
    const snapshot = await startersFor([id]);
    const again = await authorize(ing, [id]);
    expect(again.preview.outcomes[0]).toMatchObject({ action: 'skip_complete' });
    const second = await runStartersRecovery(again.plan, portsFor(ing, { acquireLineups: p.acquireLineups }));
    expect(second.outcomes[0]).toMatchObject({ action: 'skip_complete' });
    expect(second.providerCalls).toBe(0);
    expect(p.calls).toHaveLength(1);
    expect(await startersFor([id])).toEqual(snapshot);
  });

  it('preserves previously certified games and fails closed on unexpected partial games', async () => {
    const ing = await ingestion();
    const prev = nextGameId();
    const part = nextGameId();
    await addGames([prev, part]);
    await owner.query(
      `insert into analytics.game_starters (game_id, team_id, player_id, position, season, source, updated_at)
       select $1, case when i <= 5 then $2 else $3 end, p, 'G', '2026', 'bdl_lineups_api_2026', timestamptz '2026-11-05 14:45Z'
         from unnest($4::text[]) with ordinality as t(p, i)`,
      [prev, HOME, AWAY, [...HOME_IDS, ...AWAY_IDS]]
    );
    await owner.query(
      `insert into analytics.game_starters (game_id, team_id, player_id, season, source)
       select $1, $2, p, '2026', 'bdl_lineups_api_2026' from unnest($3::text[]) p`,
      [part, HOME, HOME_IDS.slice(0, 4)]
    );
    const before = await startersFor([prev, part]);
    const { plan } = await authorize(ing, [prev, part]);
    const p = provider((g) => ok200(lineupPayload(g), g));
    const summary = await runStartersRecovery(plan, portsFor(ing, { acquireLineups: p.acquireLineups }));
    expect(summary.outcomes.map((o) => o.action)).toEqual(['skip_complete', 'fail_partial']);
    expect(p.calls).toHaveLength(0);
    expect(await startersFor([prev, part])).toEqual(before);
  });

  it('fails closed with no rows for a wrong-game payload, unresolved identity, incomplete or duplicated lineups', async () => {
    const ing = await ingestion();
    const ids = [nextGameId(), nextGameId(), nextGameId(), nextGameId()];
    await addGames(ids);
    const payloads: Record<string, unknown> = {
      [ids[0]!]: lineupPayload(ids[0]!, { rowGameId: ids[1]! }),
      [ids[1]!]: lineupPayload(ids[1]!, { home: [...HOME_IDS.slice(0, 4), '700099'] }),
      [ids[2]!]: lineupPayload(ids[2]!, { home: HOME_IDS.slice(0, 4) }),
      [ids[3]!]: lineupPayload(ids[3]!, { away: ['700001', ...AWAY_IDS.slice(1)] }),
    };
    const { plan } = await authorize(ing, ids);
    const p = provider((g) => ok200(payloads[g], g));
    const summary = await runStartersRecovery(plan, portsFor(ing, { acquireLineups: p.acquireLineups }));
    expect(summary.outcomes.map((o) => o.action)).toEqual(['fail_closed', 'fail_closed', 'fail_closed', 'fail_closed']);
    expect(summary.outcomes[0]!.reason).toMatch(/payload_game_mismatch/);
    expect(summary.outcomes[1]!.reason).toMatch(/IDENTITY/);
    expect(summary.outcomes[3]!.reason).toMatch(/duplicate_player/);
    expect(summary.outcomes.every((o) => o.archiveStatus === 'ARCHIVED')).toBe(true);
    expect(await startersFor(ids)).toHaveLength(0);
  });

  it('refuses manifest games that are not season-2026 Finals before any provider request', async () => {
    const ing = await ingestion();
    const scheduled = nextGameId();
    const oldSeason = nextGameId();
    await addGames([scheduled], { status: 'Scheduled' });
    await addGames([oldSeason], { season: '2025' });
    for (const id of [scheduled, oldSeason]) {
      const plan = buildStartersRecoveryPlan({ execute: false, acknowledged: false, gameIds: [id] });
      await expect(runStartersRecovery(plan, portsFor(ing))).rejects.toThrow(/not season-2026 Final games/);
    }
  });

  it('writes nothing on 401/403, 429 or timeout, and the refusal circuit stops the batch', async () => {
    const ing = await ingestion();
    const blockedIds = [nextGameId(), nextGameId()];
    const refusedIds = [nextGameId(), nextGameId(), nextGameId(), nextGameId()];
    await addGames([...blockedIds, ...refusedIds]);

    const blocked = await authorize(ing, blockedIds);
    const b = provider(() => ({ httpStatus: 401, capture: null }));
    const bs = await runStartersRecovery(blocked.plan, portsFor(ing, { acquireLineups: b.acquireLineups }));
    expect(bs.outcomes.map((o) => o.action)).toEqual(['blocked', 'not_attempted']);
    expect(bs.stopped).toBe('subscription_blocked');

    const refused = await authorize(ing, refusedIds);
    const statuses = [429, 0, 429];
    const r = provider(() => ({ httpStatus: statuses.shift() ?? 200, capture: null }));
    const rs = await runStartersRecovery(refused.plan, portsFor(ing, { acquireLineups: r.acquireLineups }));
    expect(rs.stopped).toBe('provider_refusals');
    expect(r.calls).toHaveLength(3);
    expect(rs.admission.reservation).toBe('settled');
    expect(await startersFor([...blockedIds, ...refusedIds])).toHaveLength(0);
  });

  it('writes nothing when the archive put fails or the stored object does not read back intact', async () => {
    const ing = await ingestion();
    const putFail = nextGameId();
    const tamper = nextGameId();
    await addGames([putFail, tamper]);
    const broken: AcqArchiveStore = {
      putIfAbsent: async () => {
        throw new Error('AccessDenied');
      },
      head: async () => null,
      get: async () => null,
    };
    const a = await authorize(ing, [putFail]);
    const p1 = provider((g) => ok200(lineupPayload(g), g));
    const s1 = await runStartersRecovery(a.plan, portsFor(ing, { archiveStore: broken, acquireLineups: p1.acquireLineups }));
    expect(s1.outcomes[0]).toMatchObject({ action: 'archive_failed' });

    const tampering: AcqArchiveStore = {
      putIfAbsent: (input) => store.putIfAbsent(input),
      head: (key) => store.head(key),
      get: async (key, options) => {
        const o = await store.get(key, options);
        if (!o) return null;
        const env = JSON.parse(gunzipSync(o.body).toString('utf8'));
        env.response.body = String(env.response.body).replace('"starter":true', '"starter":false');
        return { body: gzipSync(Buffer.from(JSON.stringify(env))), metadata: o.metadata };
      },
    };
    const t = await authorize(ing, [tamper]);
    const p2 = provider((g) => ok200(lineupPayload(g), g));
    const s2 = await runStartersRecovery(t.plan, portsFor(ing, { archiveStore: tampering, acquireLineups: p2.acquireLineups }));
    expect(s2.outcomes[0]).toMatchObject({ action: 'archive_failed' });
    expect(s2.outcomes[0]!.reason).toMatch(/archive_verify_failed/);
    expect(await startersFor([putFail, tamper])).toHaveLength(0);
  });

  it('denies storage admission before any provider request', async () => {
    const ing = await ingestion();
    const id = nextGameId();
    await addGames([id]);
    const { plan } = await authorize(ing, [id]);
    const ceiling = storageWriteCeiling('current_season_box')!;
    const p = provider((g) => ok200(lineupPayload(g), g));
    for (const measure of [
      async () => ({ clusterBytes: null, measuredAt: null, source: 'starters-recovery:pg_database', valid: false, complete: false }),
      async () => ({ clusterBytes: ceiling - 1_000, measuredAt: new Date().toISOString(), source: 'starters-recovery:pg_database', valid: true, complete: true }),
    ]) {
      const s = await runStartersRecovery({ ...plan, pullRunId: `it-${randomUUID()}` }, portsFor(ing, { measure, acquireLineups: p.acquireLineups }));
      expect(s.admission.allowed).toBe(false);
      expect(s.outcomes[0]).toMatchObject({ action: 'admission_denied' });
    }
    expect(p.calls).toHaveLength(0);
    expect(await startersFor([id])).toHaveLength(0);
  });

  it('rolls back a transaction that fails after its insert', async () => {
    const ing = await ingestion();
    const id = nextGameId();
    await addGames([id]);
    const { plan } = await authorize(ing, [id]);
    const p = provider((g) => ok200(lineupPayload(g), g));
    const s = await runStartersRecovery(
      plan,
      portsFor(ing, {
        sql: sqlFor(ing, {
          afterInsert: () => {
            throw new Error('injected failure after insert');
          },
        }),
        acquireLineups: p.acquireLineups,
      })
    );
    expect(s.outcomes[0]).toMatchObject({ action: 'fail_closed' });
    expect(s.outcomes[0]!.reason).toMatch(/injected failure/);
    expect(await startersFor([id])).toHaveLength(0);
    expect((await ing.query('select 1 as alive')).rows[0]).toEqual({ alive: 1 });
  });

  it('serializes concurrent duplicate attempts: exactly one writer inserts ten rows', async () => {
    const a = await ingestion();
    const b = await ingestion();
    const id = nextGameId();
    await addGames([id]);
    const { plan } = await authorize(a, [id]);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => (release = resolve));
    const pa = provider((g) => ok200(lineupPayload(g), g), barrier);
    const pb = provider((g) => ok200(lineupPayload(g), g), barrier);
    const runs = Promise.all([
      runStartersRecovery({ ...plan, pullRunId: `it-a-${randomUUID()}` }, portsFor(a, { acquireLineups: pa.acquireLineups })),
      runStartersRecovery({ ...plan, pullRunId: `it-b-${randomUUID()}` }, portsFor(b, { acquireLineups: pb.acquireLineups })),
    ]);
    await new Promise((r) => setTimeout(r, 200));
    release();
    const results = await runs;
    const actions = results.map((r) => r.outcomes[0]!.action).sort();
    expect(actions).toEqual(['ready_written', 'skip_complete']);
    expect(results.find((r) => r.outcomes[0]!.action === 'skip_complete')!.outcomes[0]!.reason).toBe('concurrent_complete');
    expect(await startersFor([id])).toHaveLength(10);
  });

  it('enforces the provider-call cap; oversized manifests never reach the database', async () => {
    const ing = await ingestion();
    const ids = [nextGameId(), nextGameId(), nextGameId()];
    await addGames(ids);
    const { plan } = await authorize(ing, ids, { maxProviderCalls: 2 });
    const p = provider((g) => ok200(lineupPayload(g), g));
    const s = await runStartersRecovery(plan, portsFor(ing, { acquireLineups: p.acquireLineups }));
    expect(s.outcomes.map((o) => o.action)).toEqual(['ready_written', 'ready_written', 'cap_skipped']);
    expect(s.providerCalls).toBe(2);
    expect(() =>
      buildStartersRecoveryPlan({ execute: false, acknowledged: false, gameIds: Array.from({ length: 26 }, (_, i) => String(18_469_000 + i)) })
    ).toThrow(/max is 25/);
  });

  it('measures a full 25-game batch against the reservation envelope', async () => {
    const ing = await ingestion();
    const ids = Array.from({ length: 25 }, () => nextGameId());
    await addGames(ids);
    const { plan, preview } = await authorize(ing, ids);
    expect(preview.admission.physicalBoundBytes).toBe(startersRecoveryPhysicalBound(25));
    const beforeBytes = await relationBytes();
    const p = provider((g) => ok200(lineupPayload(g), g));
    returnedBytes = 0;
    const s: StartersRecoverySummary = await runStartersRecovery(plan, portsFor(ing, { acquireLineups: p.acquireLineups }));
    const batchReturned = returnedBytes;
    const afterBytes = await relationBytes();
    expect(s.rowsWritten).toBe(250);
    expect(s.providerCalls).toBe(25);
    measurements.batch25 = {
      relationGrowthBytes: afterBytes - beforeBytes,
      worstBytesBound: startersRecoveryWorstBytes(25),
      reservationBytes: startersRecoveryPhysicalBound(25),
      archiveGzipBytes: s.metrics.archiveGzipBytes,
      providerPayloadBytes: s.metrics.providerPayloadBytes,
      providerCalls: s.providerCalls,
      queries: s.metrics.queries,
      runtimeMs: s.metrics.runtimeMs,
      postWriteClusterDeltaBytes: s.metrics.postWriteClusterDeltaBytes,
      relationBytesAfter: afterBytes,
      databaseReturnedBytes: batchReturned,
    };
    expect(afterBytes - beforeBytes).toBeLessThanOrEqual(startersRecoveryWorstBytes(25));
  }, 120_000);
});
