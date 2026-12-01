import { readFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import { createStorageItPgClient, createStorageItS3Client, loadStorageItEnv, type StorageItConfig } from '@/lib/acquisition/storage-it';
import { MATERIALIZE_CLOSING_LINES_OBSERVED_SQL, MATERIALIZE_FIRST_SEEN_LINES_SQL } from '@/lib/prune/closing-lines';
import {
  MemoryPropsObjectStore,
  PropsArchiveError,
  publishGameArchive,
  s3PropsObjectStore,
} from '@/lib/historical/props-observation-archive';
import { PROPS_OBSERVATION_SCHEMA, type PropsObservationV1 } from '@/lib/historical/props-observation';
import {
  encodeResearchArtifact,
  publishResearchArtifact,
  readResearchArtifact,
  researchObjectKey,
  researchPointerKey,
} from '@/lib/historical/props-research-archive';
import { resolveHistoricalResearchSource } from '@/lib/historical/props-research-source';
import { betWon, materializeResearch, researchChecksum, statForProp, type ResearchGame, type ResearchLine } from '@/lib/historical/props-research';

const TIP = '2026-11-02T23:00:00.000Z';
const GAME: ResearchGame = { gameId: '920001', season: '2026', startTime: TIP, status: 'Final' };

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

function observation(partial: Partial<PropsObservationV1> & Pick<PropsObservationV1, 'id' | 'playerId' | 'fetchedAt'>): PropsObservationV1 {
  const clock = partial.observationClock === undefined ? 'RESPONSE_RECEIVED' : partial.observationClock;
  return {
    schema: PROPS_OBSERVATION_SCHEMA,
    gameId: 920001,
    playerName: `Player ${partial.playerId}`,
    teamId: 1,
    sportsbook: 'DraftKings',
    propType: 'points',
    marketType: 'over_under',
    side: 'over',
    lineValue: '20.5',
    oddsAmerican: -110,
    oddsDecimal: '1.91',
    impliedProbability: '0.52',
    observedAt: clock === 'RESPONSE_RECEIVED' ? partial.fetchedAt : null,
    observationClock: clock,
    pullRunId: '101',
    ...partial,
  };
}

function bindResearchSql(sql: string): string {
  return sql
    .replaceAll('raw.player_prop_snapshots_v2', 'm9c_synthetic.player_prop_snapshots_v2')
    .replaceAll('analytics.games', 'm9c_synthetic.games')
    .replaceAll('research.prop_decision_lines', 'm9c_synthetic.prop_decision_lines')
    .replaceAll('research.prop_first_seen_lines', 'm9c_synthetic.prop_first_seen_lines');
}

function withObservationId(sql: string): string {
  return sql
    .replace(
      'r.pull_run_id DESC NULLS LAST',
      'r.pull_run_id DESC NULLS LAST,\n      r.id DESC'
    )
    .replace(
      'r.pull_run_id ASC NULLS LAST',
      'r.pull_run_id ASC NULLS LAST,\n      r.id ASC'
    );
}

describe('props research archive', () => {
  it('uses the certified clock and excludes the tip and everything after it', () => {
    const rows = [
      observation({ id: uuid(1), playerId: 1, fetchedAt: '2026-11-02T22:00:00.000Z', observedAt: '2026-11-02T21:00:00.000Z', pullRunId: '104', lineValue: '21.5' }),
      observation({ id: uuid(2), playerId: 2, fetchedAt: '2026-11-02T16:00:00.000Z', observedAt: null, observationClock: null, pullRunId: '90', lineValue: '18.5' }),
      observation({ id: uuid(3), playerId: 3, fetchedAt: '2026-11-02T16:00:00.000Z', observedAt: null, observationClock: null, pullRunId: '91', lineValue: null }),
      observation({ id: uuid(4), playerId: 4, fetchedAt: TIP, pullRunId: '105', lineValue: '30.5' }),
      observation({ id: uuid(5), playerId: 5, fetchedAt: '2026-11-02T23:30:00.000Z', pullRunId: '106', lineValue: '31.5' }),
      observation({ id: uuid(6), playerId: 6, fetchedAt: '2026-11-02T16:00:00.000Z', observedAt: '2026-11-02T23:30:00.000Z', pullRunId: '111', lineValue: '19.5' }),
      observation({ id: uuid(7), playerId: 7, fetchedAt: '2026-11-02T22:00:00.000Z', marketType: 'milestone', pullRunId: '104' }),
      observation({ id: uuid(8), playerId: 8, fetchedAt: '2026-11-02T22:00:00.000Z', side: 'over', pullRunId: '104', lineValue: '21.5' }),
      observation({ id: uuid(9), playerId: 8, fetchedAt: '2026-11-02T22:00:00.000Z', side: 'over', pullRunId: '104', lineValue: '24.5' }),
    ];
    const ready = materializeResearch({ game: GAME, observations: rows, sourceObjectSha256: 'a'.repeat(64), sourceObservationChecksum: 'b'.repeat(64) });
    expect(ready.status).toBe('ready');
    if (ready.status !== 'ready') return;
    const closing = new Map(ready.artifact.closing.map((row) => [row.playerId, row]));
    expect(closing.get('1')).toMatchObject({ at: '2026-11-02T21:00:00.000Z', clock: 'RESPONSE_RECEIVED', lineValue: '21.5' });
    expect(closing.get('2')).toMatchObject({ at: '2026-11-02T16:00:00.000Z', clock: 'LEGACY_CONTROLLER_TIME' });
    expect(closing.has('3')).toBe(false);
    expect(closing.has('4')).toBe(false);
    expect(closing.has('5')).toBe(false);
    expect(closing.has('6')).toBe(false);
    expect(closing.has('7')).toBe(false);
    expect(closing.has('8')).toBe(false);
    expect(ready.artifact.unresolvedClosing).toContain('8|DraftKings|points|over');
    expect(ready.artifact.completeness).toBe('ambiguous');
    expect(materializeResearch({ game: { ...GAME, status: 'Postponed' }, observations: rows, sourceObjectSha256: 'a'.repeat(64), sourceObservationChecksum: 'b'.repeat(64) }).status).toBe('ineligible');
  });

  it('publishes an empty final game and refuses a missing game, a rewrite, and s3 mode', async () => {
    const store = new MemoryPropsObjectStore();
    const observations = [observation({ id: uuid(1), playerId: 1, fetchedAt: '2026-11-02T22:00:00.000Z', marketType: 'milestone' })];
    const source = await publishGameArchive(store, observations);
    const empty = materializeResearch({
      game: GAME,
      observations,
      sourceObjectSha256: source.pointer.objectSha256,
      sourceObservationChecksum: source.pointer.observationChecksum,
    });
    expect(empty.status).toBe('ready');
    if (empty.status !== 'ready') return;
    expect(empty.artifact.completeness).toBe('empty');
    await publishResearchArtifact(store, empty.artifact);
    const read = await readResearchArtifact(store, GAME.gameId);
    expect(read.artifact.closing).toHaveLength(0);
    expect(read.artifact.completeness).toBe('empty');
    await expect(readResearchArtifact(store, '920099')).rejects.toMatchObject({ code: 'missing' });
    const rewritten = {
      ...empty.artifact,
      closing: [{ ...observationLine(), lineValue: '99.5' }],
      closingCount: 1,
      completeness: 'complete' as const,
      closingChecksum: researchChecksum([{ ...observationLine(), lineValue: '99.5' }]),
    };
    await expect(publishResearchArtifact(store, rewritten)).rejects.toMatchObject({ code: 'conflict' });
    expect(resolveHistoricalResearchSource({})).toEqual({ kind: 'postgres' });
    expect(() => resolveHistoricalResearchSource({ HISTORICAL_PROPS_RESEARCH: 's3' })).toThrow(PropsArchiveError);
    const flipped = encodeResearchArtifact(empty.artifact);
    flipped.body[flipped.body.length - 1] = flipped.body[flipped.body.length - 1]! ^ 0xff;
    store.objects.set(researchObjectKey(GAME.gameId, flipped.sha256), { body: flipped.body, etag: '"x"' });
    store.objects.set(
      researchPointerKey(GAME.gameId),
      { body: Buffer.from(`${JSON.stringify({ schema: 'props-research.v1', gameId: GAME.gameId, objectKey: researchObjectKey(GAME.gameId, flipped.sha256), objectSha256: flipped.sha256, sourceObjectSha256: 'c'.repeat(64), sourceObservationChecksum: 'd'.repeat(64), closingCount: 0, firstSeenCount: 0, closingChecksum: empty.artifact.closingChecksum, firstSeenChecksum: empty.artifact.firstSeenChecksum, completeness: 'empty' })}\n`), etag: '"y"' }
    );
    await expect(readResearchArtifact(store, GAME.gameId)).rejects.toMatchObject({ code: 'corrupt' });
    expect(gzipSync(Buffer.alloc(8)).length).toBeGreaterThan(0);
  });

  it('keeps the previous research object when the source archive gains observations', async () => {
    const store = new MemoryPropsObjectStore();
    const firstRows = [observation({ id: uuid(1), playerId: 1, fetchedAt: '2026-11-02T16:00:00.000Z', lineValue: '18.5', pullRunId: '101' })];
    const firstArchive = await publishGameArchive(store, firstRows);
    const first = materializeResearch({
      game: GAME,
      observations: firstRows,
      sourceObjectSha256: firstArchive.pointer.objectSha256,
      sourceObservationChecksum: firstArchive.pointer.observationChecksum,
    });
    if (first.status !== 'ready') throw new Error('expected a research artifact');
    const encoded = encodeResearchArtifact(first.artifact);
    await publishResearchArtifact(store, first.artifact);
    const nextRows = [...firstRows, observation({ id: uuid(2), playerId: 1, fetchedAt: '2026-11-02T22:00:00.000Z', lineValue: '22.5', pullRunId: '104' })];
    const nextArchive = await publishGameArchive(store, nextRows);
    expect(nextArchive.status).toBe('extended');
    const next = materializeResearch({
      game: GAME,
      observations: nextRows,
      sourceObjectSha256: nextArchive.pointer.objectSha256,
      sourceObservationChecksum: nextArchive.pointer.observationChecksum,
    });
    if (next.status !== 'ready') throw new Error('expected a revised research artifact');
    const revised = await publishResearchArtifact(store, next.artifact);
    expect(revised.status).toBe('revised');
    expect(store.objects.has(researchObjectKey(GAME.gameId, encoded.sha256))).toBe(true);
    const current = await readResearchArtifact(store, GAME.gameId);
    expect(current.artifact.closing[0]?.lineValue).toBe('22.5');
  });

  it('keeps the existing closing and first-seen statements as the predicates', () => {
    const closing = readFileSync(path.resolve(__dirname, '../../prune/closing-lines.ts'), 'utf8');
    expect(closing).toContain("WHEN r.observation_clock = 'RESPONSE_RECEIVED' THEN r.observed_at");
    expect(closing).toContain('WHEN r.observation_clock IS NULL THEN r.fetched_at');
    expect(closing).toContain('d.decision_at < g.start_time');
    expect(MATERIALIZE_CLOSING_LINES_OBSERVED_SQL).not.toContain('r.id DESC');
    expect(withObservationId(MATERIALIZE_CLOSING_LINES_OBSERVED_SQL)).toContain('r.id DESC');
    expect(withObservationId(MATERIALIZE_FIRST_SEEN_LINES_SQL)).toContain('r.id ASC');
    expect(betWon('over', '21.5', 21.5)).toBe(false);
    expect(betWon('under', '21.5', 21.5)).toBe(false);
    expect(betWon('over', '21.5', 22)).toBe(true);
    expect(statForProp('points_rebounds_assists', { pts: null, reb: null, ast: null, threes: null })).toBe(0);
    expect(statForProp('blocks', { pts: 1, reb: 1, ast: 1, threes: 1 })).toBeNull();
  });
});

function observationLine(): ResearchLine {
  return {
    gameId: GAME.gameId,
    playerId: '1',
    playerName: 'Player 1',
    teamId: 1,
    sportsbook: 'DraftKings',
    propType: 'points',
    marketType: 'over_under',
    side: 'over',
    lineValue: '20.5',
    oddsAmerican: -110,
    oddsDecimal: '1.91',
    impliedProbability: '0.52',
    at: '2026-11-02T22:00:00.000Z',
    clock: 'RESPONSE_RECEIVED',
    gameStartTime: TIP,
    pullRunId: '104',
    sourceObservationId: uuid(1),
  };
}

const BOOKS = ['DraftKings', 'FanDuel', 'BetMGM', 'Caesars'];
const PROPS = ['points', 'rebounds', 'assists', 'threes', 'points_rebounds_assists'];
const PULLS = [
  { id: '90', at: '2026-11-02T14:00:00.000Z', line: '18.5', clock: null },
  { id: '101', at: '2026-11-02T16:00:00.000Z', line: '20.5', clock: 'RESPONSE_RECEIVED' as const },
  { id: '102', at: '2026-11-02T18:00:00.000Z', line: '21.5', clock: 'RESPONSE_RECEIVED' as const },
  { id: '103', at: '2026-11-02T20:00:00.000Z', line: '22.5', clock: 'RESPONSE_RECEIVED' as const },
  { id: '104', at: '2026-11-02T22:00:00.000Z', line: '21.5', clock: 'RESPONSE_RECEIVED' as const },
  { id: '105', at: TIP, line: '30.5', clock: 'RESPONSE_RECEIVED' as const },
];

function representativeObservations(): PropsObservationV1[] {
  const rows: PropsObservationV1[] = [];
  let n = 1;
  let grain = 0;
  for (const playerId of Array.from({ length: 20 }, (_, index) => index + 1)) {
    for (const sportsbook of BOOKS) {
      for (const propType of PROPS) {
        for (const side of ['over', 'under'] as const) {
          for (const pull of PULLS) {
            const missingPrice = grain % 17 === 0 && pull.id === '104';
            rows.push(
              observation({
                id: uuid(n),
                playerId,
                sportsbook,
                propType,
                side,
                fetchedAt: pull.at,
                observedAt: pull.clock === 'RESPONSE_RECEIVED' ? pull.at : null,
                observationClock: pull.clock,
                pullRunId: pull.id,
                lineValue: pull.line,
                oddsAmerican: missingPrice ? null : -110 + (grain % 5) * 5,
                oddsDecimal: missingPrice ? null : '1.91',
                impliedProbability: missingPrice ? null : '0.52',
              })
            );
            n += 1;
          }
          if (grain < 100) {
            rows.push(
              observation({
                id: uuid(n),
                playerId,
                sportsbook,
                propType,
                side,
                fetchedAt: '2026-11-02T23:30:00.000Z',
                pullRunId: '106',
                lineValue: '31.5',
              })
            );
            n += 1;
          }
          grain += 1;
        }
      }
    }
  }
  for (let extra = 0; extra < 100; extra += 1) {
    rows.push(
      observation({
        id: uuid(n),
        playerId: 1,
        propType: 'milestone',
        marketType: 'milestone',
        fetchedAt: '2026-11-02T16:00:00.000Z',
        pullRunId: '201',
        lineValue: `${extra}.5`,
        side: extra % 2 === 0 ? 'over' : 'under',
      })
    );
    n += 1;
  }
  rows.push(
    observation({
      id: uuid(n),
      playerId: 21,
      side: 'over',
      fetchedAt: '2026-11-02T22:00:00.000Z',
      pullRunId: '104',
      lineValue: '21.5',
    })
  );
  n += 1;
  rows.push(
    observation({
      id: uuid(n),
      playerId: 22,
      fetchedAt: '2026-11-02T23:30:00.000Z',
      observedAt: '2026-11-02T21:00:00.000Z',
      pullRunId: '110',
      lineValue: '19.5',
    })
  );
  n += 1;
  rows.push(
    observation({
      id: uuid(n),
      playerId: 23,
      fetchedAt: '2026-11-02T16:00:00.000Z',
      observedAt: '2026-11-02T23:30:00.000Z',
      pullRunId: '111',
      lineValue: '19.5',
    })
  );
  n += 1;
  rows.push(
    observation({
      id: uuid(n),
      playerId: 24,
      fetchedAt: '2026-11-02T22:00:00.000Z',
      pullRunId: '104',
      lineValue: '21.5',
    })
  );
  n += 1;
  rows.push(
    observation({
      id: uuid(n),
      playerId: 24,
      fetchedAt: '2026-11-02T22:00:00.000Z',
      pullRunId: '112',
      lineValue: '19.5',
    })
  );
  n += 1;
  const low = uuid(n);
  n += 1;
  const high = uuid(n);
  rows.push(observation({ id: low, playerId: 25, fetchedAt: '2026-11-02T22:00:00.000Z', pullRunId: '104', lineValue: '21.5' }));
  rows.push(observation({ id: high, playerId: 25, fetchedAt: '2026-11-02T22:00:00.000Z', pullRunId: '104', lineValue: '24.5' }));
  return rows;
}

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1';
const service = enabled ? describe : describe.skip;
const envFile =
  process.env.COURT_CONTEXT_STORAGE_IT_ENV ??
  path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');

service('props research archive on isolated storage', () => {
  let config: StorageItConfig;

  afterAll(async () => {
    if (!config) return;
    const s3 = createStorageItS3Client(config);
    for (const prefix of [
      'historical-props/schema=props-observations.v1/game=920001/',
      'historical-props/schema=props-observations.v1/game=920003/',
      'historical-props/schema=props-research.v1/game=920001/',
      'historical-props/schema=props-research.v1/game=920003/',
    ]) {
      const listed = await s3.send(new ListObjectsV2Command({ Bucket: config.s3Bucket, Prefix: prefix }));
      for (const item of listed.Contents ?? []) {
        if (item.Key) await s3.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: item.Key }));
      }
    }
    const pg = createStorageItPgClient(config);
    await pg.connect();
    try {
      await pg.query('DROP SCHEMA IF EXISTS m9c_synthetic CASCADE');
    } finally {
      await pg.end();
    }
  });

  it('matches the existing research SQL, then serves the artifact after those tables are gone', async () => {
    config = loadStorageItEnv(envFile);
    const rows = representativeObservations();
    expect(rows.length).toBeGreaterThanOrEqual(5000);
    const pg = createStorageItPgClient(config);
    await pg.connect();
    const started = process.hrtime.bigint();
    try {
      await pg.query('DROP SCHEMA IF EXISTS m9c_synthetic CASCADE');
      await pg.query('CREATE SCHEMA m9c_synthetic');
      await pg.query(`
        CREATE TABLE m9c_synthetic.games (
          game_id text PRIMARY KEY,
          season text NOT NULL,
          start_time timestamptz,
          status text
        )
      `);
      await pg.query(`
        CREATE TABLE m9c_synthetic.player_prop_snapshots_v2 (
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
          raw_json jsonb,
          CHECK (
            (observation_clock IS NULL AND observed_at IS NULL)
            OR (observation_clock = 'RESPONSE_RECEIVED' AND observed_at IS NOT NULL)
          )
        )
      `);
      await pg.query(`
        CREATE UNIQUE INDEX player_prop_snapshots_v2_pull_observation_uidx
          ON m9c_synthetic.player_prop_snapshots_v2
          (pull_run_id, game_id, player_id, sportsbook, prop_type, side, line_value)
          WHERE pull_run_id IS NOT NULL
      `);
      await pg.query(`
        CREATE TABLE m9c_synthetic.prop_decision_lines (
          game_id text NOT NULL,
          player_id text NOT NULL,
          player_name text,
          team_id integer,
          sportsbook text NOT NULL,
          prop_type text NOT NULL,
          market_type text,
          side text NOT NULL,
          line_value numeric,
          odds_american integer,
          odds_decimal numeric,
          implied_probability numeric,
          decision_at timestamptz NOT NULL,
          game_start_time timestamptz NOT NULL,
          decision_clock text,
          PRIMARY KEY (game_id, player_id, sportsbook, prop_type, side)
        )
      `);
      await pg.query(`
        CREATE TABLE m9c_synthetic.prop_first_seen_lines (
          game_id text NOT NULL,
          player_id text NOT NULL,
          player_name text,
          team_id integer,
          sportsbook text NOT NULL,
          prop_type text NOT NULL,
          market_type text,
          side text NOT NULL,
          line_value numeric,
          odds_american integer,
          odds_decimal numeric,
          implied_probability numeric,
          first_seen_at timestamptz NOT NULL,
          first_seen_clock text,
          game_start_time timestamptz NOT NULL,
          PRIMARY KEY (game_id, player_id, sportsbook, prop_type, side)
        )
      `);
      await pg.query(`
        CREATE TABLE m9c_synthetic.outcomes (
          game_id text NOT NULL,
          player_id text NOT NULL,
          points numeric,
          rebounds numeric,
          assists numeric,
          threes numeric,
          PRIMARY KEY (game_id, player_id)
        )
      `);
      await pg.query(
        `INSERT INTO m9c_synthetic.games (game_id, season, start_time, status) VALUES
           ('920001', '2026', $1, 'Final'),
           ('920002', '2026', $1, 'Postponed')`,
        [TIP]
      );
      const postponed = observation({ id: uuid(900000), playerId: 1, gameId: 920002, fetchedAt: '2026-11-02T16:00:00.000Z', pullRunId: '101' });
      await insertSnapshots(pg, [...rows, postponed]);
      await expect(
        pg.query(
          `INSERT INTO m9c_synthetic.player_prop_snapshots_v2
             (id, game_id, player_id, sportsbook, prop_type, market_type, side, line_value, fetched_at, observed_at, observation_clock, pull_run_id)
           VALUES ($1, 920001, 99, 'DraftKings', 'points', 'over_under', 'over', 20.5, $2, $2, 'RESPONSE_RECEIVED', 101),
                  ($3, 920001, 99, 'DraftKings', 'points', 'over_under', 'over', 20.5, $2, $2, 'RESPONSE_RECEIVED', 101)`,
          [uuid(910000), '2026-11-02T16:00:00.000Z', uuid(910001)]
        )
      ).rejects.toMatchObject({ code: '23505' });
      await pg.query(bindResearchSql(MATERIALIZE_CLOSING_LINES_OBSERVED_SQL));
      await pg.query(bindResearchSql(MATERIALIZE_FIRST_SEEN_LINES_SQL));
      const store = s3PropsObjectStore(createStorageItS3Client(config), config.s3Bucket);
      const published = await publishGameArchive(store, rows);
      const materializeStarted = process.hrtime.bigint();
      const research = materializeResearch({
        game: GAME,
        observations: rows,
        sourceObjectSha256: published.pointer.objectSha256,
        sourceObservationChecksum: published.pointer.observationChecksum,
      });
      const materializeMs = Number(process.hrtime.bigint() - materializeStarted) / 1e6;
      expect(research.status).toBe('ready');
      if (research.status !== 'ready') return;
      const closingSql = await pg.query<{ player_id: string; sportsbook: string; prop_type: string; side: string; line_value: string; odds_american: number | null; at: string; decision_clock: string }>(
        `SELECT player_id, sportsbook, prop_type, side, line_value::text AS line_value, odds_american,
                to_char(decision_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
                decision_clock
           FROM m9c_synthetic.prop_decision_lines
          WHERE game_id = '920001'`
      );
      const firstSql = await pg.query<{ player_id: string; sportsbook: string; prop_type: string; side: string; line_value: string; odds_american: number | null; at: string; first_seen_clock: string }>(
        `SELECT player_id, sportsbook, prop_type, side, line_value::text AS line_value, odds_american,
                to_char(first_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
                first_seen_clock
           FROM m9c_synthetic.prop_first_seen_lines
          WHERE game_id = '920001'`
      );
      const postponedRows = await pg.query(`SELECT 1 FROM m9c_synthetic.prop_decision_lines WHERE game_id = '920002'`);
      expect(postponedRows.rowCount).toBe(0);
      const closingDiff = diffLines(
        closingSql.rows.filter((row) => row.player_id !== '25'),
        research.artifact.closing,
        'decision_clock'
      );
      const firstDiff = diffLines(
        firstSql.rows.filter((row) => row.player_id !== '25'),
        research.artifact.firstSeen,
        'first_seen_clock'
      );
      expect(closingDiff).toEqual([]);
      expect(firstDiff).toEqual([]);
      expect(closingSql.rows.some((row) => row.player_id === '25')).toBe(true);
      expect(research.artifact.closing.some((row) => row.playerId === '25')).toBe(false);
      expect(research.artifact.unresolvedClosing).toContain('25|DraftKings|points|over');
      expect(research.artifact.completeness).toBe('ambiguous');
      expect(research.artifact.closing.find((row) => row.playerId === '22')?.at).toBe('2026-11-02T21:00:00.000Z');
      expect(research.artifact.closing.some((row) => row.playerId === '23')).toBe(false);
      expect(research.artifact.closing.find((row) => row.playerId === '24')?.lineValue).toBe('19.5');
      await pg.query(
        `INSERT INTO m9c_synthetic.outcomes (game_id, player_id, points, rebounds, assists, threes)
         VALUES ('920001', '1', 30, 10, 8, 3), ('920001', '2', 21.5, 7, 6, 2)`
      );
      const evaluated = await pg.query<{ player_id: string; prop_type: string; side: string; line_value: string; stat_actual: string | null; bet_won: boolean | null }>(`
        SELECT d.player_id, d.prop_type, d.side, d.line_value::text AS line_value,
          CASE lower(trim(d.prop_type))
            WHEN 'points' THEN o.points
            WHEN 'rebounds' THEN o.rebounds
            WHEN 'assists' THEN o.assists
            WHEN 'threes' THEN o.threes
            WHEN 'points_rebounds_assists' THEN coalesce(o.points, 0) + coalesce(o.rebounds, 0) + coalesce(o.assists, 0)
            ELSE NULL
          END AS stat_actual,
          CASE
            WHEN (
              CASE lower(trim(d.prop_type))
                WHEN 'points' THEN o.points
                WHEN 'rebounds' THEN o.rebounds
                WHEN 'assists' THEN o.assists
                WHEN 'threes' THEN o.threes
                WHEN 'points_rebounds_assists' THEN coalesce(o.points, 0) + coalesce(o.rebounds, 0) + coalesce(o.assists, 0)
                ELSE NULL
              END
            ) IS NULL THEN NULL
            WHEN lower(d.side) = 'over' THEN (
              CASE lower(trim(d.prop_type))
                WHEN 'points' THEN o.points
                WHEN 'rebounds' THEN o.rebounds
                WHEN 'assists' THEN o.assists
                WHEN 'threes' THEN o.threes
                WHEN 'points_rebounds_assists' THEN coalesce(o.points, 0) + coalesce(o.rebounds, 0) + coalesce(o.assists, 0)
                ELSE NULL
              END
            ) > d.line_value
            WHEN lower(d.side) = 'under' THEN (
              CASE lower(trim(d.prop_type))
                WHEN 'points' THEN o.points
                WHEN 'rebounds' THEN o.rebounds
                WHEN 'assists' THEN o.assists
                WHEN 'threes' THEN o.threes
                WHEN 'points_rebounds_assists' THEN coalesce(o.points, 0) + coalesce(o.rebounds, 0) + coalesce(o.assists, 0)
                ELSE NULL
              END
            ) < d.line_value
            ELSE NULL
          END AS bet_won
        FROM m9c_synthetic.prop_decision_lines d
        INNER JOIN m9c_synthetic.outcomes o ON o.game_id = d.game_id AND o.player_id = d.player_id
        WHERE d.player_id IN ('1', '2') AND d.sportsbook = 'DraftKings'
      `);
      const outcomes = {
        '1': { pts: 30, reb: 10, ast: 8, threes: 3 },
        '2': { pts: 21.5, reb: 7, ast: 6, threes: 2 },
      };
      for (const sqlRow of evaluated.rows) {
        const archived = research.artifact.closing.find(
          (row) => row.playerId === sqlRow.player_id && row.sportsbook === 'DraftKings' && row.propType === sqlRow.prop_type && row.side === sqlRow.side
        );
        expect(archived).toBeTruthy();
        const stat = statForProp(sqlRow.prop_type, outcomes[sqlRow.player_id as '1' | '2']);
        expect(betWon(sqlRow.side, archived!.lineValue, stat)).toBe(sqlRow.bet_won);
      }
      expect(evaluated.rows.filter((row) => row.player_id === '2' && row.prop_type === 'points').map((row) => row.bet_won)).toEqual([false, false]);
      const researchPut = await publishResearchArtifact(store, research.artifact);
      const beforeDrop = process.memoryUsage().heapUsed;
      await pg.query('DROP TABLE m9c_synthetic.player_prop_snapshots_v2');
      await pg.query('DROP TABLE m9c_synthetic.prop_decision_lines');
      await pg.query('DROP TABLE m9c_synthetic.prop_first_seen_lines');
      const duringRead: string[] = [];
      const originalQuery = pg.query.bind(pg);
      pg.query = (async (text: string, values?: unknown[]) => {
        duringRead.push(text);
        return originalQuery(text, values);
      }) as typeof pg.query;
      const retrieveStarted = process.hrtime.bigint();
      const retrieved = await readResearchArtifact(store, GAME.gameId);
      const secondObservations = [observation({ id: uuid(800000), playerId: 1, gameId: 920003, fetchedAt: '2026-11-02T16:00:00.000Z' })];
      const secondArchive = await publishGameArchive(store, secondObservations);
      const second = materializeResearch({
        game: { gameId: '920003', season: '2026', startTime: TIP, status: 'Final' },
        observations: secondObservations,
        sourceObjectSha256: secondArchive.pointer.objectSha256,
        sourceObservationChecksum: secondArchive.pointer.observationChecksum,
      });
      if (second.status !== 'ready') throw new Error('expected the second game');
      await publishResearchArtifact(store, second.artifact);
      const secondRead = await readResearchArtifact(store, '920003');
      const retrieveMs = Number(process.hrtime.bigint() - retrieveStarted) / 1e6;
      pg.query = originalQuery;
      expect(duringRead).toEqual([]);
      expect(retrieved.artifact.closingChecksum).toBe(research.artifact.closingChecksum);
      expect(secondRead.artifact.closing).toHaveLength(1);
      const afterDrop = process.memoryUsage().heapUsed;
      const removed = await pg.query(`SELECT to_regclass('m9c_synthetic.player_prop_snapshots_v2') AS snapshots, to_regclass('m9c_synthetic.prop_decision_lines') AS closing`);
      expect(removed.rows[0]).toEqual({ snapshots: null, closing: null });
      const seasonGames = 1230;
      console.info(
        JSON.stringify({
          observations: rows.length,
          closingRows: research.artifact.closingCount,
          firstSeenRows: research.artifact.firstSeenCount,
          logicalBytes: researchPut.logicalBytes,
          compressedBytes: researchPut.compressedBytes,
          requests: researchPut.requests + retrieved.requests,
          retrievalBytes: retrieved.bytes,
          materializeMs,
          retrieveMs,
          heapBefore: beforeDrop,
          heapAfter: afterDrop,
          seasonGames,
          modeledLogicalBytes: researchPut.logicalBytes * seasonGames,
          modeledCompressedBytes: researchPut.compressedBytes * seasonGames,
          assumption: 'every regular-season game has this synthetic research artifact size',
          elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
          closingDisagreements: closingDiff.length,
          firstSeenDisagreements: firstDiff.length,
        })
      );
    } finally {
      await pg.end();
    }
  }, 120_000);
});

function diffLines(
  sqlRows: Array<{ player_id: string; sportsbook: string; prop_type: string; side: string; line_value: string; odds_american: number | null; at: string; decision_clock?: string; first_seen_clock?: string }>,
  archived: ResearchLine[],
  clockField: 'decision_clock' | 'first_seen_clock'
): Array<{ playerId: string; field: string }> {
  const byKey = new Map(archived.map((row) => [`${row.playerId}|${row.sportsbook}|${row.propType}|${row.side}`, row]));
  const diffs: Array<{ playerId: string; field: string }> = [];
  if (sqlRows.length !== archived.length) diffs.push({ playerId: '*', field: `count ${sqlRows.length} ${archived.length}` });
  for (const sqlRow of sqlRows) {
    const row = byKey.get(`${sqlRow.player_id}|${sqlRow.sportsbook}|${sqlRow.prop_type}|${sqlRow.side}`);
    if (!row) {
      diffs.push({ playerId: sqlRow.player_id, field: 'missing' });
      continue;
    }
    if (Number(row.lineValue) !== Number(sqlRow.line_value)) diffs.push({ playerId: sqlRow.player_id, field: 'line' });
    if (row.oddsAmerican !== sqlRow.odds_american) diffs.push({ playerId: sqlRow.player_id, field: 'odds' });
    if (row.at !== sqlRow.at) diffs.push({ playerId: sqlRow.player_id, field: 'at' });
    if (row.clock !== sqlRow[clockField]) diffs.push({ playerId: sqlRow.player_id, field: 'clock' });
  }
  return diffs;
}

async function insertSnapshots(pg: { query: (text: string, values?: unknown[]) => Promise<unknown> }, items: PropsObservationV1[]): Promise<void> {
  const chunk = 500;
  for (let i = 0; i < items.length; i += chunk) {
    const slice = items.slice(i, i + chunk);
    await pg.query(
      `INSERT INTO m9c_synthetic.player_prop_snapshots_v2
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
}
