import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
}));

import { query, queryOne } from '@/lib/db';
import { getPlayerPropsForExplorer } from '@/lib/betting/props-explorer-serving';
import { STALE_OBSERVED_LINE_LABEL } from '@/lib/betting/props-market-context';
import { readCurrentBoard } from '@/lib/props/s3-current-board/read';
import { resetVerifiedSnapshotCacheForTests } from '@/lib/props/s3-current-board/snapshot-cache';
import { publishCurrentSnapshot, type PublishRequest } from '@/lambda/player-props-snapshot/src/f39b/publish';
import type { ProviderPage } from '@/lambda/player-props-snapshot/src/f39b/pages';
import { InMemoryPrototypeStore } from '@/lambda/player-props-snapshot/src/f39b/store';
import type { BdlPlayerPropRow } from '@/lambda/player-props-snapshot/src/types';
import { MemoryPropsObjectStore } from '@/lib/historical/props-observation-archive';
import {
  buildRestorationArtifact,
  CLOSING_COLUMNS,
  FIRST_SEEN_COLUMNS,
  SNAPSHOT_COLUMNS,
  type RestorationCell,
} from '@/lib/historical/props-source-restoration';
import { publishRestoration } from '@/lib/historical/props-source-archive';
import { clearRestorationCache } from '@/lib/historical/props-restoration-product';

const mockQuery = query as ReturnType<typeof vi.fn>;
const mockQueryOne = queryOne as ReturnType<typeof vi.fn>;

const TODAY = '2026-12-02';
const TIP = '2026-12-03T00:00:00.000Z';
const OBSERVED = '2026-12-02T16:02:51.235Z';
const FRESH_NOW = new Date('2026-12-02T16:08:39.981Z');
const STALE_NOW = new Date('2026-12-02T16:33:00.000Z');
const RETIRED = /player_prop_snapshots_v2|prop_decision_lines|prop_first_seen_lines|player_props_current/;

function row(gameId: number, playerId: number): BdlPlayerPropRow {
  return {
    id: playerId,
    game_id: gameId,
    player_id: playerId,
    vendor: 'DraftKings',
    prop_type: 'points',
    line_value: '22.5',
    market: { type: 'over_under', over_odds: -115, under_odds: -105 },
    updated_at: OBSERVED,
  };
}

function page(rows: BdlPlayerPropRow[]): ProviderPage {
  return { httpStatus: 200, payload: { data: rows, meta: { next_cursor: null } } };
}

function publishGame(store: InMemoryPrototypeStore, gameId: number, observedAt = OBSERVED) {
  const request: PublishRequest = {
    store,
    gameId: String(gameId),
    bdlGameId: gameId,
    gameDate: TODAY,
    gameStartTime: TIP,
    pullRunId: 722,
    pages: [page([row(gameId, 10)])],
    observedAt,
    controllerEnqueuedAt: '2026-12-02T16:02:09.373Z',
  };
  return publishCurrentSnapshot(request);
}

function cell(columns: readonly string[], values: Record<string, string | null>): RestorationCell[] {
  return columns.map((column) => values[column] ?? null);
}

function expectNoRetiredSql() {
  const sql = [...mockQuery.mock.calls, ...mockQueryOne.mock.calls].map((call) => String(call[0])).join('\n');
  expect(sql).not.toMatch(RETIRED);
}

async function serve(input: Parameters<typeof getPlayerPropsForExplorer>[0]) {
  return getPlayerPropsForExplorer({
    limit: 5,
    offset: 0,
    marketType: 'over_under',
    todayEt: TODAY,
    now: FRESH_NOW,
    ...input,
  });
}

describe('current and historical props routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetVerifiedSnapshotCacheForTests();
    clearRestorationCache();
    process.env.CURRENT_PROPS_SOURCE = 's3';
    process.env.HISTORICAL_PROPS_SOURCE = 's3_historical';
    mockQueryOne.mockResolvedValue({ start_time: TIP, away_abbr: 'BOS', home_abbr: 'NYK' });
    mockQuery.mockImplementation(async (sql: string) => {
      if (RETIRED.test(sql)) throw new Error('retired relation');
      if (sql.includes('analytics.players')) return [{ player_id: '10', full_name: 'Player Ten' }];
      return [];
    });
  });

  afterEach(() => {
    delete process.env.CURRENT_PROPS_SOURCE;
    delete process.env.HISTORICAL_PROPS_SOURCE;
    clearRestorationCache();
  });

  it('serves an upcoming game from the current board while historical S3 is also configured', async () => {
    const store = new InMemoryPrototypeStore();
    const historical = new MemoryPropsObjectStore();
    await publishGame(store, 21718234);

    const result = await serve({
      dateEt: TODAY,
      gameId: '21718234',
      store,
      restorationStore: historical,
    });

    expect(result.marketContext).toBe('live');
    expect(result.sourceTable).toBe('s3.player_prop_current');
    expect(result.lineLabel).toBe('Latest observed line');
    expect(result.selectedGame).toMatchObject({ gameId: '21718234', found: true, awayAbbr: 'BOS', homeAbbr: 'NYK' });
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.every((item) => item.paperBetAllowed)).toBe(true);
    expect(result.rows[0]?.playerName).toBe('Player Ten');
    expectNoRetiredSql();
  });

  it('returns an explicit current unavailable state when the upcoming board is missing', async () => {
    const currentReads: string[] = [];
    const result = await serve({
      dateEt: TODAY,
      gameId: '21718234',
      store: {
        async get(key: string) {
          currentReads.push(key);
          return null;
        },
      },
      restorationStore: new MemoryPropsObjectStore(),
    });

    expect(currentReads.length).toBeGreaterThan(0);
    expect(result.marketContext).toBe('live');
    expect(result.sourceTable).toBe('s3.player_prop_current');
    expect(result.lineLabel).toBe('Unavailable');
    expect(result.rows).toEqual([]);
    expect(result.unavailableGames).toEqual([{ gameId: '21718234', reason: 'missing' }]);
    expectNoRetiredSql();
  });

  it('labels a stale pre-tip board and does not treat it as a fresh recommendation', async () => {
    const store = new InMemoryPrototypeStore();
    await publishGame(store, 21718234);
    const closed = await readCurrentBoard({ store, gameId: '21718234', now: STALE_NOW.toISOString() });
    expect(closed).toMatchObject({ available: false, reason: 'stale' });

    const result = await serve({
      dateEt: TODAY,
      gameId: '21718234',
      now: STALE_NOW,
      store,
      restorationStore: new MemoryPropsObjectStore(),
    });

    expect(result.marketContext).toBe('live');
    expect(result.sourceTable).toBe('s3.player_prop_current');
    expect(result.lineLabel).toBe(STALE_OBSERVED_LINE_LABEL);
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.every((item) => item.lineLabel === STALE_OBSERVED_LINE_LABEL && item.paperBetAllowed === false)).toBe(true);
    expectNoRetiredSql();
  });

  it('keeps a completed game on the historical archive when both sources are configured', async () => {
    const currentReads: string[] = [];
    const historical = new MemoryPropsObjectStore();
    const artifact = buildRestorationArtifact({
      gameId: '940001',
      snapshots: [cell(SNAPSHOT_COLUMNS, {
        id: '1',
        game_id: '940001',
        player_id: '17',
        player_name: 'Neto',
        sportsbook: 'draftkings',
        prop_type: 'points',
        market_type: 'over_under',
        side: 'over',
        line_value: '20.5',
        odds_american: '-110',
        fetched_at: '2026-10-21 21:58:59.703+00',
      })],
      closing: [cell(CLOSING_COLUMNS, {
        game_id: '940001',
        player_id: '17',
        player_name: 'Neto',
        sportsbook: 'draftkings',
        prop_type: 'points',
        market_type: 'over_under',
        side: 'over',
        line_value: '20.5',
        odds_american: '-110',
        decision_at: '2026-10-21 23:00:00.125+00',
        game_start_time: '2026-10-22 00:00:00+00',
        materialized_at: '2026-10-22 01:00:00+00',
        decision_clock: null,
      })],
      firstSeen: [cell(FIRST_SEEN_COLUMNS, {
        game_id: '940001',
        player_id: '17',
        sportsbook: 'draftkings',
        prop_type: 'points',
        market_type: 'over_under',
        side: 'over',
        line_value: '20.5',
        first_seen_at: '2026-10-21 21:58:59.703+00',
        first_seen_clock: 'pre_tip',
        game_start_time: '2026-10-22 00:00:00+00',
        materialized_at: '2026-10-22 01:00:00+00',
      })],
    });
    await publishRestoration(historical, artifact, { coverageComplete: false });

    const result = await serve({
      dateEt: '2026-10-21',
      gameId: '940001',
      store: {
        async get(key: string) {
          currentReads.push(key);
          return null;
        },
      },
      restorationStore: historical,
    });

    expect(currentReads).toEqual([]);
    expect(result.marketContext).toBe('historical');
    expect(result.sourceTable).toBe('s3.props_source_restoration');
    expect(result.lineLabel).toBe('Historical closing line');
    expect(result.rows[0]?.lineValue).toBe(20.5);
    expectNoRetiredSql();
  });

  it('does not replace a past date that has no archive with the current board', async () => {
    const currentReads: string[] = [];
    const result = await serve({
      dateEt: '2026-10-21',
      gameId: '940005',
      store: {
        async get(key: string) {
          currentReads.push(key);
          return null;
        },
      },
      restorationStore: new MemoryPropsObjectStore(),
    });

    expect(currentReads).toEqual([]);
    expect(mockQueryOne).not.toHaveBeenCalled();
    expect(result.marketContext).toBe('historical');
    expect(result.sourceTable).toBe('s3.props_source_restoration');
    expect(result.unavailableGames).toEqual([{ gameId: '940005', reason: 'missing' }]);
    expect(result.rows).toEqual([]);
  });

  it('moves a game from the current board to historical after its tip date, without a relational market read', async () => {
    const store = new InMemoryPrototypeStore();
    await publishGame(store, 21718234);
    const beforeTip = await serve({
      dateEt: TODAY,
      gameId: '21718234',
      store,
      restorationStore: new MemoryPropsObjectStore(),
    });
    expect(beforeTip.sourceTable).toBe('s3.player_prop_current');
    expect(beforeTip.lineLabel).toBe('Latest observed line');

    const atTip = await serve({
      dateEt: TODAY,
      gameId: '21718234',
      now: new Date(TIP),
      store,
      restorationStore: new MemoryPropsObjectStore(),
    });
    expect(atTip.marketContext).toBe('live');
    expect(atTip.sourceTable).toBe('s3.player_prop_current');
    expect(atTip.lineLabel).toBe('Unavailable');
    expect(atTip.rows).toEqual([]);
    expect(atTip.unavailableGames).toEqual([{ gameId: '21718234', reason: 'expired' }]);

    mockQueryOne.mockResolvedValueOnce({ start_time: '2026-12-01T00:00:00.000Z', away_abbr: 'BOS', home_abbr: 'NYK' });
    const previousDate = await serve({
      dateEt: TODAY,
      gameId: '21718235',
      store,
      restorationStore: new MemoryPropsObjectStore(),
    });
    expect(previousDate.marketContext).toBe('historical');
    expect(previousDate.sourceTable).toBe('s3.props_source_restoration');
    expect(previousDate.unavailableGames).toEqual([{ gameId: '21718235', reason: 'missing' }]);
    expectNoRetiredSql();
  });

  it('reads the current board when game metadata is missing', async () => {
    const store = new InMemoryPrototypeStore();
    await publishGame(store, 21718234);
    mockQueryOne.mockResolvedValueOnce(null);

    const result = await serve({
      dateEt: TODAY,
      gameId: '21718234',
      store,
      restorationStore: new MemoryPropsObjectStore(),
    });

    expect(result.marketContext).toBe('live');
    expect(result.sourceTable).toBe('s3.player_prop_current');
    expect(result.selectedGame).toMatchObject({ found: false });
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.every((item) => item.paperBetAllowed === false)).toBe(true);
    expectNoRetiredSql();
  });

  it('still serves the current board when game and player reads are denied', async () => {
    const store = new InMemoryPrototypeStore();
    await publishGame(store, 21718234);
    mockQueryOne.mockRejectedValueOnce(new Error('permission denied for table games'));
    mockQuery.mockImplementation(async (sql: string) => {
      if (RETIRED.test(sql)) throw new Error('retired relation');
      throw new Error('permission denied');
    });

    const result = await serve({
      dateEt: TODAY,
      gameId: '21718234',
      store,
      restorationStore: new MemoryPropsObjectStore(),
    });

    expect(result.marketContext).toBe('live');
    expect(result.sourceTable).toBe('s3.player_prop_current');
    expect(result.selectedGame).toMatchObject({ found: false });
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.every((item) => item.playerName == null)).toBe(true);
    expectNoRetiredSql();
  });

  it('keeps a live ET date without gameId on the current-board path (not historical corrupt)', async () => {
    const store = new InMemoryPrototypeStore();
    await publishGame(store, 21718245);
    mockQuery.mockImplementation(async (sql: string) => {
      if (RETIRED.test(sql)) throw new Error('retired relation');
      if (sql.includes('FROM analytics.games')) {
        return [{ game_id: '21718245', start_time: TIP, away_abbr: 'BOS', home_abbr: 'NYK' }];
      }
      if (sql.includes('analytics.players')) return [{ player_id: '10', full_name: 'Player Ten' }];
      return [];
    });

    const result = await serve({
      dateEt: TODAY,
      store,
      restorationStore: new MemoryPropsObjectStore(),
    });

    expect(result.marketContext).toBe('live');
    expect(result.sourceTable).toBe('s3.player_prop_current');
    expect(result.lineLabel).toBe('Latest observed line');
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.unavailableGames ?? []).toEqual([]);
    expectNoRetiredSql();
  });

  it('serves a future scheduled game from the current board when the board exists', async () => {
    const futureDate = '2026-12-10';
    const futureTip = '2026-12-11T00:00:00.000Z';
    const store = new InMemoryPrototypeStore();
    const request: PublishRequest = {
      store,
      gameId: '21719999',
      bdlGameId: 21719999,
      gameDate: futureDate,
      gameStartTime: futureTip,
      pullRunId: 800,
      pages: [page([row(21719999, 10)])],
      observedAt: OBSERVED,
      controllerEnqueuedAt: '2026-12-02T16:02:09.373Z',
    };
    await publishCurrentSnapshot(request);
    mockQueryOne.mockResolvedValue({ start_time: futureTip, away_abbr: 'LAL', home_abbr: 'GSW' });

    const result = await serve({
      dateEt: futureDate,
      todayEt: TODAY,
      gameId: '21719999',
      store,
      restorationStore: new MemoryPropsObjectStore(),
    });

    // dateEt >= todayEt stays live; future scheduled games use the current-board path.
    expect(result.marketContext).toBe('live');
    expect(result.sourceTable).toBe('s3.player_prop_current');
    expect(result.rows.length).toBeGreaterThan(0);
    expectNoRetiredSql();
  });

  it('routes mixed slate games per lifecycle: upcoming current, finalized historical', async () => {
    const store = new InMemoryPrototypeStore();
    await publishGame(store, 21718245);
    const historical = new MemoryPropsObjectStore();
    const artifact = buildRestorationArtifact({
      gameId: '21717922',
      snapshots: [cell(SNAPSHOT_COLUMNS, {
        id: '1',
        game_id: '21717922',
        player_id: '17',
        player_name: 'Neto',
        sportsbook: 'draftkings',
        prop_type: 'points',
        market_type: 'over_under',
        side: 'over',
        line_value: '20.5',
        odds_american: '-110',
        fetched_at: '2026-10-21 21:58:59.703+00',
      })],
      closing: [cell(CLOSING_COLUMNS, {
        game_id: '21717922',
        player_id: '17',
        player_name: 'Neto',
        sportsbook: 'draftkings',
        prop_type: 'points',
        market_type: 'over_under',
        side: 'over',
        line_value: '20.5',
        odds_american: '-110',
        decision_at: '2026-10-21 23:00:00.125+00',
        game_start_time: '2026-10-22 00:00:00+00',
        materialized_at: '2026-10-22 01:00:00+00',
        decision_clock: null,
      })],
      firstSeen: [cell(FIRST_SEEN_COLUMNS, {
        game_id: '21717922',
        player_id: '17',
        sportsbook: 'draftkings',
        prop_type: 'points',
        market_type: 'over_under',
        side: 'over',
        line_value: '20.5',
        first_seen_at: '2026-10-21 21:58:59.703+00',
        first_seen_clock: 'pre_tip',
        game_start_time: '2026-10-22 00:00:00+00',
        materialized_at: '2026-10-22 01:00:00+00',
      })],
    });
    await publishRestoration(historical, artifact, { coverageComplete: false });

    const upcoming = await serve({
      dateEt: TODAY,
      gameId: '21718245',
      store,
      restorationStore: historical,
    });
    expect(upcoming.marketContext).toBe('live');
    expect(upcoming.sourceTable).toBe('s3.player_prop_current');

    const restored = await serve({
      dateEt: '2026-10-21',
      gameId: '21717922',
      store,
      restorationStore: historical,
    });
    expect(restored.marketContext).toBe('historical');
    expect(restored.sourceTable).toBe('s3.props_source_restoration');
    expect(restored.rows[0]?.lineValue).toBe(20.5);
  });

  it('distinguishes denied locate from missing and corrupt historical pointers', async () => {
    const base = new MemoryPropsObjectStore();
    const deniedStore = {
      get: base.get.bind(base),
      putIfAbsent: base.putIfAbsent.bind(base),
      putPointer: base.putPointer.bind(base),
      async locate() {
        return 'denied' as const;
      },
    };
    const denied = await serve({
      dateEt: '2026-10-21',
      gameId: '21718234',
      store: { async get() { return null; } },
      restorationStore: deniedStore,
    });
    expect(denied.marketContext).toBe('historical');
    expect(denied.unavailableGames).toEqual([{ gameId: '21718234', reason: 'denied' }]);

    const missing = await serve({
      dateEt: '2026-10-21',
      gameId: '21718234',
      store: { async get() { return null; } },
      restorationStore: new MemoryPropsObjectStore(),
    });
    expect(missing.unavailableGames).toEqual([{ gameId: '21718234', reason: 'missing' }]);

    const corruptStore = new MemoryPropsObjectStore();
    await corruptStore.putIfAbsent(
      'historical-props/schema=props-source-restoration.v1/game=21718234/published.json',
      Buffer.from('{'),
      'application/json',
    );
    const corrupt = await serve({
      dateEt: '2026-10-21',
      gameId: '21718234',
      store: { async get() { return null; } },
      restorationStore: corruptStore,
    });
    expect(corrupt.unavailableGames).toEqual([{ gameId: '21718234', reason: 'corrupt' }]);
  });
});
