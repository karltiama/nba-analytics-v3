import { describe, expect, it } from 'vitest';
import { MemoryPropsObjectStore } from '@/lib/historical/props-observation-archive';
import type { ArchivedPull } from '@/lib/historical/props-lifecycle';
import type { ResearchGame } from '@/lib/historical/props-research';
import { handler, runHistoricalFinalizer } from '../historical-finalizer';

const GAME: ResearchGame = { gameId: '930001', season: '2026', startTime: '2026-12-15T23:00:00.000Z', status: 'Final' };

const pull: ArchivedPull = {
  pullRunId: '10',
  coverage: 'archived',
  archiveKey: 'pull-10',
  observedAt: '2026-12-15T18:00:00.000Z',
  controllerEnqueuedAt: '2026-12-15T17:00:00.000Z',
  observationClock: 'RESPONSE_RECEIVED',
  rows: [{
    playerId: 7,
    playerName: 'A',
    teamId: 1,
    sportsbook: 'draftkings',
    propType: 'points',
    marketType: 'over_under',
    side: 'over',
    lineValue: '20.5',
    oddsAmerican: -110,
    oddsDecimal: '1.91',
    impliedProbability: '0.52',
    rawJsonPresent: true,
  }],
};

describe('historical finalizer entry', () => {
  it('stays disabled for a handler invocation and an unset dry run', async () => {
    await expect(handler()).resolves.toEqual({ status: 'disabled', processed: 0 });
    await expect(runHistoricalFinalizer({ env: {} })).resolves.toEqual({ status: 'disabled', processed: 0 });
  });

  it('finalizes one injected game and leaves incomplete coverage explicit', async () => {
    const complete = await runHistoricalFinalizer({
      env: { HISTORICAL_FINALIZER: 'dry_run' },
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [pull],
      observationStore: new MemoryPropsObjectStore(),
      researchStore: new MemoryPropsObjectStore(),
    });
    expect(complete).toEqual({ status: 'complete', processed: 1 });
    const incomplete = await runHistoricalFinalizer({
      env: { HISTORICAL_FINALIZER: 'dry_run' },
      game: GAME,
      requiredPullIds: ['10', '11'],
      pulls: [pull],
      observationStore: new MemoryPropsObjectStore(),
      researchStore: new MemoryPropsObjectStore(),
    });
    expect(incomplete.status).toBe('incomplete');
  });
});
