import { describe, expect, it } from 'vitest';
import { MemoryPropsObjectStore, readPublishedGame } from '@/lib/historical/props-observation-archive';
import { finalizeHistoricalGame, type ArchivedPull } from '@/lib/historical/props-lifecycle';
import { PROPS_ARCHIVE_MAX_OBSERVATIONS } from '@/lib/historical/props-observation';
import { readResearchArtifact } from '@/lib/historical/props-research-archive';
import type { ResearchGame } from '@/lib/historical/props-research';

const GAME: ResearchGame = { gameId: '21718276', season: '2026', startTime: '2026-12-16T00:00:00.000Z', status: 'Final' };
const BOOKS = ['draftkings', 'fanduel', 'betmgm', 'caesars', 'betrivers', 'fanatics', 'espnbet', 'hardrock'];
const PROPS = ['points', 'rebounds', 'assists', 'threes', 'points_rebounds_assists', 'points_rebounds', 'points_assists', 'rebounds_assists', 'steals', 'blocks'];

/** One pull shaped like a Dec 15 board: ~7,600 rows across players, books, props and alt lines. */
function bigPull(pullRunId: string, minutesBeforeTip: number, universe: ArchivedPull['universe'], rows: number): ArchivedPull {
  const tip = Date.parse(GAME.startTime);
  const observedAt = new Date(tip - minutesBeforeTip * 60_000).toISOString();
  const out: ArchivedPull['rows'] = [];
  for (let i = 0; out.length < rows; i += 1) {
    const playerId = 1_000_000 + (i % 24);
    const book = BOOKS[Math.floor(i / 24) % BOOKS.length]!;
    const prop = PROPS[Math.floor(i / (24 * BOOKS.length)) % PROPS.length]!;
    const alt = Math.floor(i / (24 * BOOKS.length * PROPS.length));
    for (const side of ['over', 'under']) {
      out.push({
        playerId,
        playerName: `Player ${playerId}`,
        teamId: playerId % 2 === 0 ? 1610612737 : 1610612738,
        sportsbook: book,
        propType: prop,
        marketType: 'over_under',
        side,
        lineValue: (10.5 + alt).toFixed(1),
        oddsAmerican: side === 'over' ? -115 : -105,
        oddsDecimal: side === 'over' ? '1.8696' : '1.9524',
        impliedProbability: side === 'over' ? '0.534884' : '0.512195',
        rawJsonPresent: true,
      });
    }
  }
  return {
    pullRunId,
    coverage: 'archived',
    archiveKey: `pull-${pullRunId}`,
    observedAt,
    controllerEnqueuedAt: new Date(Date.parse(observedAt) - 60_000).toISOString(),
    observationClock: 'RESPONSE_RECEIVED',
    universe,
    rows: out.slice(0, rows),
  };
}

describe('Dec 2026 game sizes fit the archive caps', () => {
  it('finalizes a 38k-observation, 5-pull game that the old 20k / 8 MB caps refused', async () => {
    const pulls = [
      bigPull('852', 600, 'broad', 6_428),
      bigPull('853', 300, 'broad', 7_278),
      bigPull('854', 120, 'near_tip', 7_290),
      bigPull('857', 40, 'near_tip', 8_748),
      bigPull('858', 12, 'closing', 8_422),
    ];
    const total = pulls.reduce((sum, p) => sum + p.rows.length, 0);
    expect(total).toBeGreaterThan(38_000);
    expect(total).toBeLessThan(PROPS_ARCHIVE_MAX_OBSERVATIONS);

    const store = new MemoryPropsObjectStore();
    const result = await finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: pulls.map((p) => p.pullRunId),
      pulls,
      observationStore: store,
      researchStore: store,
    });
    expect(result.status).toBe('complete');
    expect(result.observations).toBe(total);

    const archive = await readPublishedGame(store, Number(GAME.gameId));
    expect(archive.rows.length).toBe(total);
    const research = await readResearchArtifact(store, GAME.gameId);
    expect(research.artifact.gameId).toBe(GAME.gameId);
  }, 60_000);
});
