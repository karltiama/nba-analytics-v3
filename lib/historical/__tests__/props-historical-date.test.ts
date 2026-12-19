import { describe, expect, it } from 'vitest';
import { MemoryPropsObjectStore, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { finalizeHistoricalGame, type ArchivedPull } from '@/lib/historical/props-lifecycle';
import { serveHistoricalDate } from '@/lib/historical/props-historical-date';

function closingPull(gameId: string, startTime: string, players: number[]): ArchivedPull {
  const observedAt = new Date(Date.parse(startTime) - 12 * 60_000).toISOString();
  return {
    pullRunId: `${gameId}10`,
    coverage: 'archived',
    archiveKey: `pull-${gameId}`,
    observedAt,
    controllerEnqueuedAt: new Date(Date.parse(observedAt) - 60_000).toISOString(),
    observationClock: 'RESPONSE_RECEIVED',
    universe: 'closing',
    rows: players.flatMap((playerId) => ['over', 'under'].map((side) => ({
      playerId,
      playerName: null,
      teamId: 1,
      sportsbook: 'draftkings',
      propType: 'points',
      marketType: 'over_under',
      side,
      lineValue: '20.5',
      oddsAmerican: -110,
      oddsDecimal: '1.91',
      impliedProbability: '0.52',
      rawJsonPresent: true,
    }))),
  };
}

async function finalize(store: PropsObjectStore, gameId: string, startTime: string, players: number[]): Promise<void> {
  const pull = closingPull(gameId, startTime, players);
  const result = await finalizeHistoricalGame({
    game: { gameId, season: '2026', startTime, status: 'Final' },
    requiredPullIds: [pull.pullRunId],
    pulls: [pull],
    observationStore: store,
    researchStore: store,
  });
  expect(result.status).toBe('complete');
}

describe('whole past date in Props Explorer', () => {
  it('serves every archived game on the date, pages across games, and fills names and teams', async () => {
    const store = new MemoryPropsObjectStore();
    await finalize(store, '960001', '2026-12-15T00:00:00.000Z', [1, 2]);
    await finalize(store, '960002', '2026-12-15T01:00:00.000Z', [3, 4, 5]);
    const reads: string[] = [];
    const counting: PropsObjectStore = {
      putIfAbsent: store.putIfAbsent.bind(store),
      putPointer: store.putPointer.bind(store),
      get: async (key, max) => { reads.push(key); return store.get(key, max); },
    };
    const input = {
      dateEt: '2026-12-14',
      limit: 100,
      offset: 0,
      store: counting,
      loadGames: async () => [
        { gameId: '960001', awayAbbr: 'WAS', homeAbbr: 'BOS' },
        { gameId: '960002', awayAbbr: 'MIA', homeAbbr: 'MEM' },
        { gameId: '960003', awayAbbr: 'MIL', homeAbbr: 'HOU' },
      ],
      playerNames: async (ids: string[]) => new Map(ids.map((id) => [id, `Player ${id}`])),
    };

    const all = await serveHistoricalDate(input);
    expect(all.totalMatching).toBe(10);
    expect(new Set(all.rows.map((row) => String(row.gameId)))).toEqual(new Set(['960001', '960002']));
    expect(all.rows.every((row) => row.playerName?.startsWith('Player '))).toBe(true);
    expect(all.rows.find((row) => String(row.gameId) === '960002')).toMatchObject({ awayTeamAbbr: 'MIA', homeTeamAbbr: 'MEM' });
    expect(all.unavailableGames).toEqual([{ gameId: '960003', reason: 'missing' }]);

    // A page that straddles the two games.
    const page = await serveHistoricalDate({ ...input, offset: 3, limit: 2 });
    expect(page.totalMatching).toBe(10);
    expect(page.rows.map((row) => String(row.gameId))).toEqual(['960001', '960002']);

    // The full observation archive (movement) is opened only for games on the page.
    reads.length = 0;
    const first = await serveHistoricalDate({ ...input, offset: 0, limit: 2 });
    expect(first.rows.map((row) => String(row.gameId))).toEqual(['960001', '960001']);
    const observationPointers = reads.filter((key) => key.includes('props-observations.v1') && key.endsWith('/published.json'));
    expect(observationPointers).toEqual(['historical-props/schema=props-observations.v1/game=960001/published.json']);

    // Name search works on filled names.
    const named = await serveHistoricalDate({ ...input, playerName: 'player 4' });
    expect(named.totalMatching).toBe(2);
    expect(named.rows.every((row) => row.playerName === 'Player 4')).toBe(true);
  });
});

describe('finalized past-date price columns', () => {
  it('fills best price, vs average and fair probability like restored dates', async () => {
    const { serveFinalizedHistorical } = await import('@/lib/historical/props-finalized-serving');
    const store = new MemoryPropsObjectStore();
    const startTime = '2026-12-15T00:00:00.000Z';
    const pull = closingPull('960101', startTime, [7]);
    const quote = (sportsbook: string, side: string, oddsAmerican: number, oddsDecimal: string, implied: string) => ({
      playerId: 7, playerName: null, teamId: 1, sportsbook, propType: 'points', marketType: 'over_under', side,
      lineValue: '20.5', oddsAmerican, oddsDecimal, impliedProbability: implied, rawJsonPresent: true,
    });
    pull.rows = [
      quote('draftkings', 'over', -110, '1.9091', '0.523810'),
      quote('draftkings', 'under', -110, '1.9091', '0.523810'),
      quote('fanduel', 'over', 100, '2.0000', '0.500000'),
      quote('fanduel', 'under', -120, '1.8333', '0.545455'),
    ];
    const done = await finalizeHistoricalGame({
      game: { gameId: '960101', season: '2026', startTime, status: 'Final' },
      requiredPullIds: [pull.pullRunId], pulls: [pull], observationStore: store, researchStore: store,
    });
    expect(done.status).toBe('complete');
    const served = await serveFinalizedHistorical({ dateEt: '2026-12-14', gameId: '960101', limit: 10, offset: 0, store });
    const dkOver = served.rows.find((row) => row.sportsbook === 'draftkings' && row.side === 'over')!;
    const fdOver = served.rows.find((row) => row.sportsbook === 'fanduel' && row.side === 'over')!;
    expect(dkOver.bestPrice).toMatchObject({ sportsbook: 'fanduel', oddsDecimal: 2, bookCount: 2, isBest: false, marketWide: true });
    expect(fdOver.bestPrice?.isBest).toBe(true);
    expect(dkOver.bestPrice?.vsAverage).toBeCloseTo(1.9091 / ((1.9091 + 2) / 2) - 1, 6);
    expect(dkOver.fairProbability).toBeCloseTo(0.5, 6);
    expect(fdOver.fairProbability).toBeCloseTo(0.5 / (0.5 + 0.545455), 5);
  });
});

describe('one selected sportsbook is still compared with the market', () => {
  it('finalized: a single book keeps the cross-book best price', async () => {
    const { serveFinalizedHistorical } = await import('@/lib/historical/props-finalized-serving');
    const store = new MemoryPropsObjectStore();
    const startTime = '2026-12-15T00:00:00.000Z';
    const pull = closingPull('960201', startTime, [7]);
    const quote = (sportsbook: string, side: string, oddsAmerican: number, oddsDecimal: string, implied: string) => ({
      playerId: 7, playerName: null, teamId: 1, sportsbook, propType: 'assists', marketType: 'over_under', side,
      lineValue: '3.5', oddsAmerican, oddsDecimal, impliedProbability: implied, rawJsonPresent: true,
    });
    pull.rows = [
      quote('caesars', 'over', 125, '2.2500', '0.444444'),
      quote('fanduel', 'over', 142, '2.4200', '0.413223'),
      quote('draftkings', 'over', 130, '2.3000', '0.434783'),
    ];
    await finalizeHistoricalGame({
      game: { gameId: '960201', season: '2026', startTime, status: 'Final' },
      requiredPullIds: [pull.pullRunId], pulls: [pull], observationStore: store, researchStore: store,
    });
    const one = await serveFinalizedHistorical({ dateEt: '2026-12-14', gameId: '960201', sportsbook: 'caesars', limit: 10, offset: 0, store });
    expect(one.totalMatching).toBe(1);
    expect(one.priceScope).toBe('market');
    expect(one.rows[0]?.bestPrice).toMatchObject({ sportsbook: 'fanduel', bookCount: 3, isBest: false, marketWide: true });
    expect(one.rows[0]?.bestPrice?.vsAverage).not.toBeNull();

    const two = await serveFinalizedHistorical({ dateEt: '2026-12-14', gameId: '960201', sportsbook: 'caesars,draftkings', limit: 10, offset: 0, store });
    expect(two.priceScope).toBe('selected_books');
    expect(two.rows.find((row) => row.sportsbook === 'caesars')?.bestPrice).toMatchObject({ sportsbook: 'draftkings', bookCount: 2, marketWide: false });
  });
});
