import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createStorageItPgClient, createStorageItS3Client, loadStorageItEnv, type StorageItConfig } from '@/lib/acquisition/storage-it';
import { selectEligibleObservations } from '@/lib/quick-builds/eligibility';
import {
  PROPS_ARCHIVE_MAX_COMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  PROPS_OBSERVATION_SCHEMA,
  type PropsObservationV1,
  movementFor,
} from '@/lib/historical/props-observation';
import {
  MemoryPropsObjectStore,
  PropsArchiveError,
  buildGameArchive,
  gunzipBounded,
  logicalJsonBytes,
  propsObjectKey,
  propsPointerKey,
  publishGameArchive,
  readPublishedGame,
  s3PropsObjectStore,
} from '@/lib/historical/props-observation-archive';
import { readMovement, readQuickBuildPull, resolveHistoricalPropsSource } from '@/lib/historical/props-observation-source';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

function row(input: Partial<PropsObservationV1> & Pick<PropsObservationV1, 'id' | 'fetchedAt' | 'gameId' | 'playerId'>): PropsObservationV1 {
  return {
    schema: PROPS_OBSERVATION_SCHEMA,
    playerName: `Athlete ${input.playerId}`,
    teamId: 10,
    sportsbook: 'DraftKings',
    propType: 'points',
    marketType: 'over_under',
    side: 'over',
    lineValue: '20.5',
    oddsAmerican: -110,
    oddsDecimal: '1.909',
    impliedProbability: '0.524',
    observedAt: input.fetchedAt,
    observationClock: 'RESPONSE_RECEIVED',
    pullRunId: '500',
    ...input,
  };
}

const BOOKS = ['DraftKings', 'FanDuel', 'BetMGM', 'Caesars', 'PointsBet', 'BetRivers'];
const PROPS = ['points', 'rebounds', 'assists', 'threes', 'points_rebounds', 'points_assists', 'rebounds_assists', 'points_rebounds_assists'];
const NAMES = ['Adebayo', 'Brunson', 'Cunningham', 'Doncic', 'Edwards', 'Fox', 'Gilgeous', 'Haliburton', 'Irving', 'Jokic'];
const PULLS = ['100', '200', '300', '400', '500'];

function representativeGame(gameId: number, count: number, idStart: number): PropsObservationV1[] {
  const rows: PropsObservationV1[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = uuid(idStart + i);
    const pull = PULLS[i % PULLS.length]!;
    const complete = pull === '500';
    const milestone = i % 23 === 0;
    const missingPrice = i % 31 === 0 && !milestone;
    const stamp = new Date(Date.UTC(2026, 10, 2, 12, 0, 0) + i * 1000);
    if (i % 17 === 0 && i > 0) stamp.setTime(stamp.getTime() - 1000);
    const playerId = 2000 + (i % 40);
    const name = `${NAMES[i % NAMES.length]} ${playerId} ${id} appearance ${i} venue-${(i * 17) % 97}`;
    const line = `${5 + (i % 70)}.${(i * 3) % 10}`;
    rows.push(
      row({
        id,
        gameId,
        playerId,
        playerName: name,
        teamId: 20 + (i % 12),
        sportsbook: BOOKS[i % BOOKS.length]!,
        propType: milestone ? 'points' : PROPS[i % PROPS.length]!,
        marketType: milestone ? 'milestone' : 'over_under',
        side: milestone ? 'yes' : i % 2 === 0 ? 'over' : 'under',
        lineValue: line,
        oddsAmerican: missingPrice ? null : -220 + ((i * 13) % 360),
        oddsDecimal: missingPrice ? null : (1.05 + ((i * 19) % 500) / 100).toFixed(3),
        impliedProbability: missingPrice ? null : (0.2 + ((i * 11) % 700) / 1000).toFixed(4),
        fetchedAt: stamp.toISOString(),
        observedAt: complete ? stamp.toISOString() : null,
        observationClock: complete ? 'RESPONSE_RECEIVED' : null,
        pullRunId: pull,
      })
    );
  }
  return rows;
}

function scriptedMovementRows(): PropsObservationV1[] {
  const gameId = 910001;
  const playerId = 1001;
  const base = {
    gameId,
    playerId,
    playerName: 'Scripted 1001 a91f',
    teamId: 14,
    sportsbook: 'DraftKings',
    propType: 'points',
    pullRunId: '500',
  };
  return [
    row({ ...base, id: uuid(1), fetchedAt: '2026-11-02T15:00:00.000Z', marketType: 'milestone', side: 'over', lineValue: '20.5', oddsAmerican: 500, oddsDecimal: '6.000' }),
    row({ ...base, id: uuid(2), fetchedAt: '2026-11-02T15:00:00.000Z', side: 'over', lineValue: '22.5', oddsAmerican: -250, oddsDecimal: '1.400' }),
    row({ ...base, id: uuid(4), fetchedAt: '2026-11-02T15:00:00.000Z', side: 'under', lineValue: '22.5', oddsAmerican: 180, oddsDecimal: '2.800' }),
    row({ ...base, id: uuid(5), fetchedAt: '2026-11-02T15:00:00.000Z', side: 'under', lineValue: '20.5', oddsAmerican: -110, oddsDecimal: '1.909' }),
    row({ ...base, id: uuid(3), fetchedAt: '2026-11-02T15:00:00.000Z', side: 'over', lineValue: '20.5', oddsAmerican: -110, oddsDecimal: '1.909' }),
    row({ ...base, id: uuid(8), fetchedAt: '2026-11-02T18:00:00.000Z', side: 'over', lineValue: '21.5', oddsAmerican: -115, oddsDecimal: '1.870' }),
    row({ ...base, id: uuid(9), fetchedAt: '2026-11-02T18:00:00.000Z', side: 'under', lineValue: '20.5', oddsAmerican: 110, oddsDecimal: '2.100' }),
    row({ ...base, id: uuid(10), fetchedAt: '2026-11-02T18:00:00.000Z', side: 'over', lineValue: '20.5', oddsAmerican: -180, oddsDecimal: '1.556' }),
    row({ ...base, id: uuid(7), fetchedAt: '2026-11-02T18:00:00.000Z', side: 'over', lineValue: '20.5', oddsAmerican: -140, oddsDecimal: '1.714' }),
    row({ ...base, id: uuid(6), fetchedAt: '2026-11-02T18:00:00.000Z', side: 'under', lineValue: '21.5', oddsAmerican: -105, oddsDecimal: '1.952' }),
    row({ ...base, id: uuid(11), fetchedAt: '2026-11-02T20:00:00.000Z', side: 'over', lineValue: '21.5', oddsAmerican: -120, oddsDecimal: '1.833' }),
  ];
}

const movementKey = {
  gameId: 910001,
  playerId: 1001,
  sportsbook: 'draftkings',
  propType: 'points',
  side: 'over',
  lineValue: 20.5,
  oddsAmerican: -140,
  oddsDecimal: 1.714,
};

describe('props observation archive', () => {
  it('orders by fetched time and id, and keeps the lower id for a same-time price', () => {
    const rows = scriptedMovementRows().reverse();
    const movement = movementFor(rows, movementKey);
    expect(movement).toMatchObject({ openOddsAmerican: -110, mainLineOpen: 20.5, mainLineNow: 21.5, direction: 'toward' });
    expect(movement?.points.filter((point) => point.at === '2026-11-02T18:00:00.000Z')).toEqual([
      { at: '2026-11-02T18:00:00.000Z', oddsAmerican: -140 },
    ]);
  });

  it('refuses a dropped source id and accepts the same publication twice', async () => {
    const store = new MemoryPropsObjectStore();
    const rows = scriptedMovementRows();
    const first = await publishGameArchive(store, rows);
    const again = await publishGameArchive(store, rows);
    expect(first.status).toBe('created');
    expect(again.status).toBe('idempotent');
    const late = row({
      id: uuid(12),
      gameId: 910001,
      playerId: 1002,
      fetchedAt: '2026-11-02T21:00:00.000Z',
      propType: 'assists',
      lineValue: '6.5',
    });
    const extended = await publishGameArchive(store, [...rows, late]);
    expect(extended.status).toBe('extended');
    expect(store.objects.has(propsObjectKey(910001, first.pointer.objectSha256))).toBe(true);
    const published = await readPublishedGame(store, 910001);
    expect(published.rows).toHaveLength(rows.length + 1);
    await expect(publishGameArchive(store, rows.slice(1))).rejects.toMatchObject({ code: 'conflict' });
    const rewritten = published.rows.map((item, index) =>
      index === 0 ? { ...item, oddsAmerican: 250, lineValue: '99.5', fetchedAt: '2026-11-03T00:00:00.000Z' } : item
    );
    await expect(publishGameArchive(store, rewritten)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringMatching(/changed an archived observation/),
    });
  });

  it('refuses a missing, corrupt, oversized, or unknown archive', async () => {
    const store = new MemoryPropsObjectStore();
    await expect(readPublishedGame(store, 910001)).rejects.toMatchObject({ code: 'missing' });
    const built = buildGameArchive(scriptedMovementRows());
    store.objects.set(built.key, { body: built.body, etag: '"1"' });
    const bad = Buffer.from(built.body);
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff;
    store.objects.set(propsPointerKey(910001), { body: Buffer.from(`${JSON.stringify(built.pointer)}\n`), etag: '"2"' });
    store.objects.set(built.key, { body: bad, etag: '"3"' });
    await expect(readPublishedGame(store, 910001)).rejects.toMatchObject({ code: 'corrupt' });
    expect(() => gunzipBounded(Buffer.alloc(PROPS_ARCHIVE_MAX_COMPRESSED_BYTES + 1), 10)).toThrow(PropsArchiveError);
    const bomb = gzipSync(Buffer.alloc(PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES + 1, 0x61));
    await expect(gunzipBounded(bomb, PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES)).rejects.toMatchObject({ code: 'too_large' });
    expect(resolveHistoricalPropsSource({})).toEqual({ kind: 'postgres' });
    expect(() => resolveHistoricalPropsSource({ HISTORICAL_PROPS_ARCHIVE: 's3' })).toThrow(PropsArchiveError);
  });

  it('refuses an observation count above the cap and an unsupported schema', () => {
    const tooMany = Array.from({ length: 20_001 }, (_, index) =>
      row({ id: uuid(index + 1), gameId: 910001, playerId: 1001, fetchedAt: `2026-11-02T15:00:${String(index % 60).padStart(2, '0')}.000Z` })
    );
    expect(() => buildGameArchive(tooMany)).toThrow(/cap/);
    const unsupported = scriptedMovementRows().map((item) => ({ ...item, schema: 'props-observations.v0' }));
    expect(() => buildGameArchive(unsupported as unknown as PropsObservationV1[])).toThrow(/schema/);
  });

  it('orders the live movement query by fetched time and id', () => {
    const source = readFileSync(path.resolve(__dirname, '../../betting/props-explorer-serving.ts'), 'utf8');
    expect(source).toContain('ORDER BY s.fetched_at, s.id');
  });
});

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1';
const service = enabled ? describe : describe.skip;
const envFile =
  process.env.COURT_CONTEXT_STORAGE_IT_ENV ??
  path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');

service('props observation archive on isolated storage', () => {
  let config: StorageItConfig;
  const written: string[] = [];

  afterAll(async () => {
    if (!config) return;
    const s3 = createStorageItS3Client(config);
    for (const key of written) await s3.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: key }));
    const pg = createStorageItPgClient(config);
    await pg.connect();
    try {
      await pg.query('DROP SCHEMA IF EXISTS m9b_synthetic CASCADE');
    } finally {
      await pg.end();
    }
  });

  it('matches movement and quick builds from MinIO after the synthetic table is gone', async () => {
    config = loadStorageItEnv(envFile);
    const scripted = scriptedMovementRows();
    const filler = representativeGame(910001, 5200, 1000).filter((item) => item.playerId !== 1001);
    const primary = [...scripted, ...filler.slice(0, 5000 - scripted.length)];
    expect(primary.length).toBeGreaterThanOrEqual(5000);
    const other = representativeGame(910002, 250, 20000);
    const pg = createStorageItPgClient(config);
    await pg.connect();
    const insert = async (items: PropsObservationV1[]) => {
      const chunk = 500;
      for (let i = 0; i < items.length; i += chunk) {
        const slice = items.slice(i, i + chunk);
        await pg.query(
          `INSERT INTO m9b_synthetic.player_prop_snapshots_v2
             (id, game_id, player_id, player_name, team_id, sportsbook, prop_type, market_type, side,
              line_value, odds_american, odds_decimal, implied_probability, fetched_at, observed_at,
              observation_clock, pull_run_id)
           SELECT * FROM unnest(
             $1::uuid[], $2::int[], $3::int[], $4::text[], $5::int[], $6::text[], $7::text[], $8::text[], $9::text[],
             $10::numeric[], $11::int[], $12::numeric[], $13::numeric[], $14::timestamptz[], $15::timestamptz[],
             $16::text[], $17::bigint[]
           )`,
          [
            slice.map((item) => item.id),
            slice.map((item) => item.gameId),
            slice.map((item) => item.playerId),
            slice.map((item) => item.playerName),
            slice.map((item) => item.teamId),
            slice.map((item) => item.sportsbook),
            slice.map((item) => item.propType),
            slice.map((item) => item.marketType),
            slice.map((item) => item.side),
            slice.map((item) => item.lineValue),
            slice.map((item) => item.oddsAmerican),
            slice.map((item) => item.oddsDecimal),
            slice.map((item) => item.impliedProbability),
            slice.map((item) => item.fetchedAt),
            slice.map((item) => item.observedAt),
            slice.map((item) => item.observationClock),
            slice.map((item) => item.pullRunId),
          ]
        );
      }
    };
    try {
      await pg.query('CREATE SCHEMA m9b_synthetic');
      await pg.query(`
        CREATE TABLE m9b_synthetic.player_prop_snapshots_v2 (
          id uuid PRIMARY KEY,
          game_id integer NOT NULL,
          player_id integer NOT NULL,
          player_name text,
          team_id integer,
          sportsbook text,
          prop_type text,
          market_type text,
          side text,
          line_value numeric,
          odds_american integer,
          odds_decimal numeric,
          implied_probability numeric,
          fetched_at timestamptz NOT NULL,
          observed_at timestamptz,
          observation_clock text,
          pull_run_id bigint,
          CHECK (
            (observation_clock IS NULL AND observed_at IS NULL)
            OR (observation_clock = 'RESPONSE_RECEIVED' AND observed_at IS NOT NULL)
          )
        )
      `);
      await insert(primary);
      await insert(other);
    } finally {
      await pg.end();
    }

    const reader = createStorageItPgClient(config);
    await reader.connect();
    const source = { kind: 'postgres' as const };
    const postgresArgs = { client: reader, relation: 'm9b_synthetic.player_prop_snapshots_v2' };
    const relationalMovement = await readMovement({ source, key: movementKey, postgres: postgresArgs });
    const relationalQuick = await readQuickBuildPull({
      source,
      pullRunId: '500',
      gameId: 910001,
      sportsbook: 'DraftKings',
      propTypes: ['points'],
      postgres: postgresArgs,
    });
    const loaded = await reader.query<{ game_id: number }>(
      'SELECT game_id FROM m9b_synthetic.player_prop_snapshots_v2 WHERE game_id = 910002 LIMIT 1'
    );
    expect(loaded.rowCount).toBe(1);
    await reader.end();

    const store = s3PropsObjectStore(createStorageItS3Client(config), config.s3Bucket);
    const primaryRows = (
      await readPostgresObservationsSafe(config, 910001)
    );
    const otherRows = await readPostgresObservationsSafe(config, 910002);
    const built = buildGameArchive(primaryRows);
    const otherBuilt = buildGameArchive(otherRows);
    const published = await publishGameArchive(store, primaryRows);
    const otherPublished = await publishGameArchive(store, otherRows);
    written.push(built.key, propsPointerKey(910001), otherBuilt.key, propsPointerKey(910002));
    expect(published.status).toBe('created');
    expect(otherPublished.status).toBe('created');
    const repeated = await publishGameArchive(store, primaryRows);
    expect(repeated.status).toBe('idempotent');

    const archiveSource = { kind: 'isolated' as const };
    const started = process.hrtime.bigint();
    const heapBefore = process.memoryUsage().heapUsed;
    const archiveMovement = await readMovement({ source: archiveSource, key: movementKey, archive: store });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    const archiveQuick = await readQuickBuildPull({
      source: archiveSource,
      pullRunId: '500',
      gameId: 910001,
      sportsbook: 'DraftKings',
      propTypes: ['points'],
      postgres: { client: { query: async () => { throw new Error('archive reader queried postgres'); } } },
      archive: store,
    });
    const cachedStarted = process.hrtime.bigint();
    const second = await readMovement({ source: archiveSource, key: movementKey, archive: store });
    const secondMs = Number(process.hrtime.bigint() - cachedStarted) / 1e6;
    expect(second.movement).toEqual(archiveMovement.movement);
    expect(second.requests).toBe(archiveMovement.requests);
    expect(archiveMovement.movement).toEqual(relationalMovement.movement);
    expect(archiveMovement.queries).toBe(0);
    expect(archiveQuick.rows).toEqual(relationalQuick.rows);
    expect(archiveQuick.clock).toEqual(relationalQuick.clock);
    expect(archiveQuick.queries).toBe(0);
    expect(archiveQuick.rows.some((item) => item.gameId === '910002')).toBe(false);
    const attempts = [
      { pullRunId: '500', gameId: '910001', status: 'success', rowsStored: archiveQuick.clock.snapshotRows, completedAt: '2026-11-02T20:05:00.000Z', observationClock: 'RESPONSE_RECEIVED' },
    ];
    const games = [{ gameId: '910001', startTime: '2026-11-02T23:00:00.000Z', status: 'Scheduled' }];
    const policy = { mode: 'research_snapshot' as const, asOf: '2026-11-02T21:00:00.000Z' };
    expect(selectEligibleObservations({ policy, games, attempts, observations: archiveQuick.rows }).observations).toEqual(
      selectEligibleObservations({ policy, games, attempts, observations: relationalQuick.rows }).observations
    );

    const drop = createStorageItPgClient(config);
    await drop.connect();
    await drop.query('DROP TABLE m9b_synthetic.player_prop_snapshots_v2');
    await expect(readMovement({ source, key: movementKey, postgres: { client: drop, relation: 'm9b_synthetic.player_prop_snapshots_v2' } })).rejects.toThrow();
    await drop.end();
    const afterDrop = await readMovement({ source: archiveSource, key: movementKey, archive: store });
    const afterQuick = await readQuickBuildPull({
      source: archiveSource,
      pullRunId: '500',
      gameId: 910001,
      sportsbook: 'DraftKings',
      propTypes: ['points'],
      archive: store,
    });
    expect(afterDrop.movement).toEqual(relationalMovement.movement);
    expect(afterDrop.queries).toBe(0);
    expect(afterQuick.rows).toEqual(relationalQuick.rows);

    console.info(
      JSON.stringify({
        observations: built.pointer.observationCount,
        pulls: built.pointer.pullCount,
        logicalBytes: logicalJsonBytes(primaryRows),
        compressedBytes: built.body.length,
        pointerBytes: Buffer.byteLength(`${JSON.stringify(built.pointer)}\n`),
        otherObservations: otherBuilt.pointer.observationCount,
        otherCompressedBytes: otherBuilt.body.length,
        movementRequests: archiveMovement.requests,
        movementBytes: archiveMovement.bytes,
        quickRequests: archiveQuick.requests,
        quickBytes: archiveQuick.bytes,
        coldMs: elapsedMs,
        secondMs,
        heapDelta: process.memoryUsage().heapUsed - heapBefore,
        rss: process.memoryUsage().rss,
      })
    );
  }, 120000);
});

async function readPostgresObservationsSafe(config: StorageItConfig, gameId: number): Promise<PropsObservationV1[]> {
  const client = createStorageItPgClient(config);
  await client.connect();
  try {
    const { readPostgresObservations } = await import('@/lib/historical/props-observation-source');
    const read = await readPostgresObservations(client, [gameId], 'm9b_synthetic.player_prop_snapshots_v2');
    return read.rows;
  } finally {
    await client.end();
  }
}
