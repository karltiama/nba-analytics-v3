import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { computeMovement } from '@/lib/betting/props-explorer-movement';
import {
  createStorageItPgClient,
  createStorageItS3Client,
  loadStorageItEnv,
  type StorageItConfig,
} from '@/lib/acquisition/storage-it';
import {
  PROPS_MOVEMENT_HISTORY_SQL,
  buildGameObject,
  buildManifest,
  historyForKey,
  movementFromHistory,
  parseGameObject,
  publishPropsMovementArchive,
  readPropsMovement,
  verifyManifest,
  type PropsMovementArchiveObservation,
  type PropsMovementKey,
} from '@/lib/historical/props-movement-archive';

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1';
const envFile =
  process.env.COURT_CONTEXT_STORAGE_IT_ENV ??
  path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');

const GAME = 900001;
const OTHER_GAME = 900002;
const PLAYER = 101;
const OTHER_PLAYER = 102;

function id(suffix: string): string {
  return `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
}

function row(input: Partial<PropsMovementArchiveObservation> & Pick<PropsMovementArchiveObservation, 'id' | 'fetchedAt'>): PropsMovementArchiveObservation {
  return {
    gameId: GAME,
    playerId: PLAYER,
    sportsbook: 'DraftKings',
    propType: 'points',
    marketType: 'over_under',
    side: 'over',
    lineValue: '20.5',
    oddsAmerican: -110,
    oddsDecimal: '1.909',
    ...input,
  };
}

const observations: PropsMovementArchiveObservation[] = [
  row({ id: id('1'), fetchedAt: '2026-11-01T15:00:00.000Z', marketType: 'milestone', side: 'over', lineValue: '20.5', oddsAmerican: 500, oddsDecimal: '6.000' }),
  row({ id: id('6'), fetchedAt: '2026-11-01T18:00:00.000Z', side: 'under', lineValue: '21.5', oddsAmerican: -105, oddsDecimal: '1.952' }),
  row({ id: id('2'), fetchedAt: '2026-11-01T15:00:00.000Z', side: 'over', lineValue: '22.5', oddsAmerican: -250, oddsDecimal: '1.400' }),
  row({ id: id('3'), fetchedAt: '2026-11-01T15:00:00.000Z', side: 'over', lineValue: '20.5', oddsAmerican: -110, oddsDecimal: '1.909' }),
  row({ id: id('4'), fetchedAt: '2026-11-01T15:00:00.000Z', side: 'under', lineValue: '22.5', oddsAmerican: 180, oddsDecimal: '2.800' }),
  row({ id: id('5'), fetchedAt: '2026-11-01T15:00:00.000Z', side: 'under', lineValue: '20.5', oddsAmerican: -110, oddsDecimal: '1.909' }),
  row({ id: id('7'), fetchedAt: '2026-11-01T18:00:00.000Z', side: 'over', lineValue: '20.5', oddsAmerican: -140, oddsDecimal: '1.714' }),
  row({ id: id('8'), fetchedAt: '2026-11-01T18:00:00.000Z', side: 'over', lineValue: '21.5', oddsAmerican: -115, oddsDecimal: '1.870' }),
  row({ id: id('9'), fetchedAt: '2026-11-01T18:00:00.000Z', side: 'under', lineValue: '20.5', oddsAmerican: 110, oddsDecimal: '2.100' }),
  row({ id: id('b'), fetchedAt: '2026-11-01T20:00:00.000Z', side: 'over', lineValue: '21.5', oddsAmerican: -120, oddsDecimal: '1.833' }),
  row({ id: id('a'), fetchedAt: '2026-11-01T18:00:00.000Z', side: 'over', lineValue: '20.5', oddsAmerican: -180, oddsDecimal: '1.556' }),
  row({ id: id('10'), playerId: OTHER_PLAYER, sportsbook: 'FanDuel', propType: 'rebounds', fetchedAt: '2026-11-01T15:00:00.000Z', side: 'over', lineValue: '8.5', oddsAmerican: -120, oddsDecimal: '1.833' }),
  row({ id: id('11'), playerId: OTHER_PLAYER, sportsbook: 'FanDuel', propType: 'rebounds', fetchedAt: '2026-11-01T15:00:00.000Z', side: 'under', lineValue: '8.5', oddsAmerican: -110, oddsDecimal: '1.909' }),
  row({ id: id('12'), propType: 'assists', fetchedAt: '2026-11-01T15:00:00.000Z', side: 'over', lineValue: '6.5', oddsAmerican: -105, oddsDecimal: '1.952' }),
  row({ id: id('20'), gameId: OTHER_GAME, fetchedAt: '2026-11-01T12:00:00.000Z', side: 'over', lineValue: '19.5', oddsAmerican: -130, oddsDecimal: '1.769' }),
  row({ id: id('21'), gameId: OTHER_GAME, fetchedAt: '2026-11-01T12:00:00.000Z', side: 'under', lineValue: '19.5', oddsAmerican: 100, oddsDecimal: '2.000' }),
];

const asked: PropsMovementKey = {
  gameId: GAME,
  playerId: PLAYER,
  sportsbook: 'draftkings',
  propType: 'points',
  side: 'over',
  lineValue: 20.5,
  oddsAmerican: -140,
  oddsDecimal: 1.714,
};

function expectedFromRows(rows: PropsMovementArchiveObservation[]) {
  return movementFromHistory(asked, historyForKey(rows, asked));
}

describe('props movement archive', () => {
  it('matches computeMovement and ignores milestone, incomplete, and other keys', () => {
    const history = historyForKey(observations, asked);
    expect(history.some((item) => item.oddsAmerican === 500)).toBe(false);
    expect(history.some((item) => item.lineValue === 19.5)).toBe(false);
    expect(history.some((item) => item.lineValue === 8.5)).toBe(false);
    const fromArchive = movementFromHistory(asked, history);
    const direct = computeMovement(
      { side: asked.side, lineValue: asked.lineValue, oddsAmerican: asked.oddsAmerican, oddsDecimal: asked.oddsDecimal },
      history
    );
    expect(fromArchive).toEqual(direct);
    expect(fromArchive).toMatchObject({
      openOddsAmerican: -110,
      mainLineOpen: 20.5,
      mainLineNow: 21.5,
      direction: 'toward',
    });
    const exact = fromArchive?.points.filter((point) => point.at === '2026-11-01T18:00:00.000Z');
    expect(exact).toEqual([{ at: '2026-11-01T18:00:00.000Z', oddsAmerican: -140 }]);
  });

  it('keeps one game in each object and rejects a bad checksum', () => {
    const first = buildGameObject(GAME, observations);
    const second = buildGameObject(OTHER_GAME, observations);
    const manifest = buildManifest([first, second]);
    verifyManifest(manifest, new Map([[first.key, first.body], [second.key, second.body]]));
    expect(first.key).not.toBe(second.key);
    expect(parseGameObject(first.body, first.sha256).every((row) => row.gameId === GAME)).toBe(true);
    expect(() => parseGameObject(first.body, '0'.repeat(64))).toThrow(/checksum/);
  });

  it('uses the live movement predicates', () => {
    const source = readFileSync(path.resolve(__dirname, '../../betting/props-explorer-serving.ts'), 'utf8');
    expect(source).toContain("JOIN raw.player_prop_snapshots_v2 s");
    expect(source).toContain("WHERE lower(s.market_type) = 'over_under'");
    expect(source).toContain('AND s.line_value IS NOT NULL');
    expect(PROPS_MOVEMENT_HISTORY_SQL).toContain("WHERE lower(s.market_type) = 'over_under'");
    expect(PROPS_MOVEMENT_HISTORY_SQL).toContain('ORDER BY s.fetched_at, s.id');
  });
});

const service = enabled ? describe : describe.skip;

service('props movement archive on isolated storage', () => {
  let config: StorageItConfig;
  let createdTable = false;
  const written: string[] = [];

  afterAll(async () => {
    if (!config) return;
    const s3 = createStorageItS3Client(config);
    for (const key of written) {
      await s3.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: key }));
    }
    if (!createdTable) return;
    const pg = createStorageItPgClient(config);
    await pg.connect();
    try {
      await pg.query('DROP TABLE IF EXISTS raw.player_prop_snapshots_v2');
    } finally {
      await pg.end();
    }
  });

  it('returns the postgres movement result from the game object and does not read the other game', async () => {
    config = loadStorageItEnv(envFile);
    const pg = createStorageItPgClient(config);
    await pg.connect();
    let postgresMovement: unknown;
    try {
      const existing = await pg.query<{ present: string | null }>(
        `SELECT to_regclass('raw.player_prop_snapshots_v2')::text AS present`
      );
      expect(existing.rows[0]?.present).toBeNull();
      await pg.query(`CREATE SCHEMA IF NOT EXISTS raw`);
      createdTable = true;
      await pg.query(`
        CREATE TABLE raw.player_prop_snapshots_v2 (
          id uuid PRIMARY KEY,
          game_id integer NOT NULL,
          player_id integer NOT NULL,
          sportsbook text,
          prop_type text,
          market_type text,
          side text,
          line_value numeric,
          odds_american integer,
          odds_decimal numeric,
          fetched_at timestamptz NOT NULL
        )
      `);
      for (const item of observations) {
        await pg.query(
          `INSERT INTO raw.player_prop_snapshots_v2
             (id, game_id, player_id, sportsbook, prop_type, market_type, side, line_value, odds_american, odds_decimal, fetched_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            item.id,
            item.gameId,
            item.playerId,
            item.sportsbook,
            item.propType,
            item.marketType,
            item.side,
            item.lineValue,
            item.oddsAmerican,
            item.oddsDecimal,
            item.fetchedAt,
          ]
        );
      }
      const found = await pg.query<{
        side: string | null;
        line_value: string | null;
        odds_american: number | null;
        odds_decimal: string | null;
        fetched_at: Date;
      }>(PROPS_MOVEMENT_HISTORY_SQL, [[GAME], [PLAYER], ['draftkings'], ['points']]);
      postgresMovement = computeMovement(
        { side: 'over', lineValue: 20.5, oddsAmerican: -140, oddsDecimal: 1.714 },
        found.rows.map((item) => ({
          side: item.side,
          lineValue: item.line_value == null ? null : Number(item.line_value),
          oddsAmerican: item.odds_american,
          oddsDecimal: item.odds_decimal == null ? null : Number(item.odds_decimal),
          observedAt: item.fetched_at,
        }))
      );
    } finally {
      await pg.end();
    }

    const local = expectedFromRows(observations);
    expect(postgresMovement).toEqual(local);

    const s3 = createStorageItS3Client(config);
    const first = buildGameObject(GAME, observations);
    const second = buildGameObject(OTHER_GAME, observations);
    const published = await publishPropsMovementArchive(s3, config.s3Bucket, [first, second]);
    written.push(first.key, second.key, published.manifestKey);

    const started = process.hrtime.bigint();
    const cpu = process.cpuUsage();
    const read = await readPropsMovement({ client: s3, bucket: config.s3Bucket, gameIds: [GAME], key: asked });
    const elapsedNs = Number(process.hrtime.bigint() - started);
    const cpuAfter = process.cpuUsage(cpu);
    expect(read.movement).toEqual(postgresMovement);
    expect(read.stats.postgresQueries).toBe(0);
    expect(read.stats.keys).toEqual([published.manifestKey, first.key]);
    expect(read.stats.keys).not.toContain(second.key);
    expect(read.stats.bytes).toBeLessThan(first.body.length + 4096);

    const cached = await readPropsMovement({
      client: s3,
      bucket: config.s3Bucket,
      gameIds: [GAME],
      key: asked,
      manifest: read.manifest,
    });
    expect(cached.stats.requests).toBe(1);
    expect(cached.movement).toEqual(postgresMovement);

    const playerScoped = await readPropsMovement({
      client: s3,
      bucket: config.s3Bucket,
      gameIds: [GAME, OTHER_GAME],
      key: asked,
      manifest: read.manifest,
    });
    expect(playerScoped.stats.requests).toBe(2);
    expect(playerScoped.stats.keys).toEqual([first.key, second.key]);

    const logical = Buffer.byteLength(observations.map((item) => JSON.stringify(item)).join('\n'), 'utf8');
    console.info(
      JSON.stringify({
        logicalBytes: logical,
        gameBytes: first.body.length,
        otherGameBytes: second.body.length,
        manifestRequests: published.requests,
        publishedBytes: published.bytes,
        coldRequests: read.stats.requests,
        coldBytes: read.stats.bytes,
        cachedRequests: cached.stats.requests,
        cachedBytes: cached.stats.bytes,
        playerRequests: playerScoped.stats.requests,
        playerBytes: playerScoped.stats.bytes,
        elapsedMs: elapsedNs / 1e6,
        cpuUserMicros: cpuAfter.user,
        cpuSystemMicros: cpuAfter.system,
        rss: process.memoryUsage().rss,
      })
    );
  });
});
