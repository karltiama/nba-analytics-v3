import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { MemoryPropsObjectStore, PropsArchiveError, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { publishRestoration } from '@/lib/historical/props-source-archive';
import { researchPointerKey } from '@/lib/historical/props-research-archive';
import {
  buildRestorationArtifact,
  CLOSING_COLUMNS,
  FIRST_SEEN_COLUMNS,
  SNAPSHOT_COLUMNS,
  type RestorationCell,
} from '@/lib/historical/props-source-restoration';
import { finalizeHistoricalGame, type ArchivedPull } from '@/lib/historical/props-lifecycle';
import { clearRestorationCache } from '@/lib/historical/props-restoration-product';

const queries: string[] = [];
const currentBoard = { marker: 'current-board' };
const {
  requireBettingAuth,
  websiteCurrentBoardStore,
  configuredRestorationStore,
  getPlayerPropsForExplorer,
} = vi.hoisted(() => ({
  requireBettingAuth: vi.fn(),
  websiteCurrentBoardStore: vi.fn(),
  configuredRestorationStore: vi.fn(),
  getPlayerPropsForExplorer: vi.fn(),
}));

vi.mock('@/lib/auth/require-betting-auth', () => ({
  requireBettingAuth: (...args: unknown[]) => requireBettingAuth(...args),
}));

vi.mock('@/lib/props/s3-current-board/website-store', () => ({
  websiteCurrentBoardStore: () => websiteCurrentBoardStore(),
}));

vi.mock('@/lib/historical/props-restoration-product', async () => {
  const actual = await vi.importActual<typeof import('@/lib/historical/props-restoration-product')>(
    '@/lib/historical/props-restoration-product'
  );
  return {
    ...actual,
    configuredRestorationStore: () => configuredRestorationStore(),
  };
});

vi.mock('@/lib/betting/props-explorer-serving', async () => {
  const actual = await vi.importActual<typeof import('@/lib/betting/props-explorer-serving')>(
    '@/lib/betting/props-explorer-serving'
  );
  getPlayerPropsForExplorer.mockImplementation(actual.getPlayerPropsForExplorer);
  return {
    ...actual,
    getPlayerPropsForExplorer: (...args: unknown[]) => getPlayerPropsForExplorer(...args),
  };
});

vi.mock('@/lib/db', () => ({
  query: async (sql: string) => {
    queries.push(sql);
    throw new Error(`unexpected query ${sql.slice(0, 80)}`);
  },
  queryOne: async (sql: string) => {
    queries.push(sql);
    throw new Error(`unexpected query ${sql.slice(0, 80)}`);
  },
}));

vi.mock('@/lib/betting/ai-briefing-eligibility', () => ({
  isIngestionFrozen: () => false,
}));

import { GET } from '@/app/api/betting/props-explorer/route';

function row(columns: readonly string[], values: Record<string, string | null>): RestorationCell[] {
  return columns.map((column) => values[column] ?? null);
}

const snapshot = row(SNAPSHOT_COLUMNS, {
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
});

const closing = row(CLOSING_COLUMNS, {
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
});

const firstSeen = row(FIRST_SEEN_COLUMNS, {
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
});

const finalizedPull: ArchivedPull = {
  pullRunId: '10',
  coverage: 'archived',
  archiveKey: 'pull-10',
  universe: 'closing',
  observedAt: '2026-12-15T22:48:00.000Z',
  controllerEnqueuedAt: '2026-12-15T22:47:00.000Z',
  observationClock: 'RESPONSE_RECEIVED',
  rows: [{
    playerId: 17,
    playerName: 'Neto',
    teamId: 1,
    sportsbook: 'draftkings',
    propType: 'points',
    marketType: 'over_under',
    side: 'over',
    lineValue: '22.5',
    oddsAmerican: -110,
    oddsDecimal: '1.91',
    impliedProbability: '0.52',
    rawJsonPresent: true,
  }],
};

function authed() {
  return {
    ok: true as const,
    auth: { userId: '11111111-1111-1111-1111-111111111111', email: 'a@example.com', accessToken: 't' },
    withAuthCookies: (response: NextResponse) => response,
  };
}

async function archive(): Promise<MemoryPropsObjectStore> {
  const store = new MemoryPropsObjectStore();
  const artifact = buildRestorationArtifact({
    gameId: '940001',
    snapshots: [snapshot],
    closing: [closing],
    firstSeen: [firstSeen],
  });
  await publishRestoration(store, artifact, { coverageComplete: false });
  const earlierPull: ArchivedPull = {
    ...finalizedPull,
    pullRunId: '9',
    archiveKey: 'pull-9',
    observedAt: '2026-12-15T16:00:00.000Z',
    controllerEnqueuedAt: '2026-12-15T15:00:00.000Z',
    rows: [{ ...finalizedPull.rows[0], oddsAmerican: -105 }],
  };
  await finalizeHistoricalGame({
    game: { gameId: '940010', season: '2026', startTime: '2026-12-15T23:00:00.000Z', status: 'Final' },
    requiredPullIds: ['9', '10'],
    pulls: [earlierPull, finalizedPull],
    observationStore: store,
    researchStore: store,
  });
  await store.putIfAbsent(researchPointerKey('940004'), Buffer.from('{'), 'application/json');
  return store;
}

function request(gameId: string) {
  return GET(new NextRequest(`http://localhost/api/betting/props-explorer?game_id=${gameId}&limit=5`));
}

function expectNoReconciledSql() {
  const sql = queries.join('\n');
  expect(sql).not.toMatch(/player_prop_snapshots_v2/);
  expect(sql).not.toMatch(/prop_decision_lines/);
  expect(sql).not.toMatch(/prop_first_seen_lines/);
}

describe('GET /api/betting/props-explorer historical store wiring', () => {
  let store: MemoryPropsObjectStore;

  beforeEach(async () => {
    vi.clearAllMocks();
    queries.length = 0;
    clearRestorationCache();
    process.env.HISTORICAL_PROPS_SOURCE = 's3_historical';
    store = await archive();
    requireBettingAuth.mockResolvedValue(authed());
    websiteCurrentBoardStore.mockReturnValue(currentBoard);
    configuredRestorationStore.mockReturnValue(store);
    getPlayerPropsForExplorer.mockImplementation(
      (await vi.importActual<typeof import('@/lib/betting/props-explorer-serving')>(
        '@/lib/betting/props-explorer-serving'
      )).getPlayerPropsForExplorer
    );
  });

  afterEach(() => {
    clearRestorationCache();
    delete process.env.HISTORICAL_PROPS_SOURCE;
  });

  it('serves guests from the same stores without reconciled SQL', async () => {
    requireBettingAuth.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    });
    const response = await request('940001');
    expect(response.status).toBe(200);
    expect(getPlayerPropsForExplorer).toHaveBeenCalledOnce();
    expectNoReconciledSql();
  });

  it('passes the restoration store and leaves the current-board store unchanged', async () => {
    const response = await request('940001');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(getPlayerPropsForExplorer).toHaveBeenCalledWith(expect.objectContaining({
      gameId: '940001',
      store: currentBoard,
      restorationStore: store,
    }));
    expect(body.meta.sourceTable).toBe('s3.props_source_restoration');
    expect(body.rows[0]?.lineValue).toBe(20.5);
    expect(body.rows[0]?.movementAvailability).toBe('calculated');
    expect(body.meta.historicalProvenance?.sourceCoverage).toBe('unavailable');
    expectNoReconciledSql();
  });

  it('serves a finalized-only game from the research archive', async () => {
    const response = await request('940010');
    const body = await response.json();
    expect(body.meta.sourceTable).toBe('s3.props_research');
    expect(body.rows[0]?.lineValue).toBe(22.5);
    expect(body.rows[0]?.movementAvailability).toBe('calculated');
    expectNoReconciledSql();
  });

  it('reports a missing pointer without a relational read', async () => {
    const response = await request('940005');
    const body = await response.json();
    expect(body.rows).toEqual([]);
    expect(body.meta.unavailableGames).toEqual([{ gameId: '940005', reason: 'missing' }]);
    expectNoReconciledSql();
  });

  it('reports a corrupt pointer and a denied read', async () => {
    const corrupt = await request('940004');
    expect((await corrupt.json()).meta.unavailableGames).toEqual([{ gameId: '940004', reason: 'corrupt' }]);

    const deniedStore: PropsObjectStore = {
      async get(key, maxBytes) {
        if (key === researchPointerKey('940006')) throw new PropsArchiveError('not_covered', 'denied');
        return store.get(key, maxBytes);
      },
    };
    configuredRestorationStore.mockReturnValue(deniedStore);
    const denied = await request('940006');
    expect((await denied.json()).meta.unavailableGames).toEqual([{ gameId: '940006', reason: 'denied' }]);
    expectNoReconciledSql();
  });

  it('reports missing store configuration instead of reading PostgreSQL', async () => {
    configuredRestorationStore.mockReturnValue(null);
    const response = await request('940001');
    const body = await response.json();
    expect(getPlayerPropsForExplorer).toHaveBeenCalledWith(expect.objectContaining({
      store: currentBoard,
      restorationStore: null,
    }));
    expect(body.rows).toEqual([]);
    expect(body.meta.unavailableGames).toEqual([{ gameId: '940001', reason: 'unconfigured' }]);
    expectNoReconciledSql();
  });
});
