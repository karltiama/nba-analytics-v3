import path from 'node:path';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryPropsObjectStore } from '@/lib/historical/props-observation-archive';
import { preserveResearchRows, type ResearchGame } from '@/lib/historical/props-research';
import {
  finalizeHistoricalGame,
  finalizationStatus,
  observationsFromPulls,
  type ArchivedPull,
} from '@/lib/historical/props-lifecycle';
import { publishResearchArtifact, readResearchArtifact } from '@/lib/historical/props-research-archive';

const GAME: ResearchGame = { gameId: '930001', season: '2026', startTime: '2026-12-15T23:00:00.000Z', status: 'Final' };

function pull(partial: Partial<ArchivedPull> & Pick<ArchivedPull, 'pullRunId' | 'coverage'>): ArchivedPull {
  return {
    archiveKey: partial.coverage === 'archived' ? `pull-${partial.pullRunId}` : null,
    observedAt: '2026-12-15T18:00:00.000Z',
    controllerEnqueuedAt: '2026-12-15T17:00:00.000Z',
    observationClock: 'RESPONSE_RECEIVED',
    rows: [],
    ...partial,
  };
}

describe('props lifecycle coverage', () => {
  it('keeps a missing pull incomplete and an explicit empty pull empty', () => {
    expect(finalizationStatus({ gameStatus: 'Scheduled', requiredPullIds: ['1'], pulls: [], observationCount: 0 })).toBe('ineligible');
    expect(finalizationStatus({ gameStatus: 'Final', requiredPullIds: [], pulls: [], observationCount: 0 })).toBe('incomplete');
    expect(finalizationStatus({ gameStatus: 'Final', requiredPullIds: ['1'], pulls: [pull({ pullRunId: '1', coverage: 'pending' })], observationCount: 0 })).toBe('pending');
    expect(finalizationStatus({ gameStatus: 'Final', requiredPullIds: ['1'], pulls: [pull({ pullRunId: '1', coverage: 'failed' })], observationCount: 0 })).toBe('incomplete');
    expect(finalizationStatus({ gameStatus: 'Final', requiredPullIds: ['1'], pulls: [pull({ pullRunId: '1', coverage: 'archived', rows: [] })], observationCount: 0 })).toBe('empty');
    expect(finalizationStatus({
      gameStatus: 'Final',
      requiredPullIds: ['1'],
      pulls: [pull({ pullRunId: '1', coverage: 'archived' }), pull({ pullRunId: '2', coverage: 'failed' })],
      observationCount: 1,
    })).toBe('incomplete');
    expect(finalizationStatus({
      gameStatus: 'Final',
      requiredPullIds: ['1'],
      pulls: [pull({ pullRunId: '1', coverage: 'archived' }), pull({ pullRunId: '2', coverage: 'post_tip' })],
      observationCount: 1,
    })).toBe('complete');
    expect(readFileSync(path.resolve(__dirname, '../../../lambda/player-props-snapshot/worker.ts'), 'utf8')).toContain(
      "if (publicationMode !== 's3_current_board') await assertObservationClockSchema(pool);"
    );
  });

  it('refuses a changed observation and keeps a preserved research artifact', async () => {
    const observations = new MemoryPropsObjectStore();
    const research = new MemoryPropsObjectStore();
    const rows = pull({
      pullRunId: '10',
      coverage: 'archived',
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
    });
    const first = await finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [rows],
      observationStore: observations,
      researchStore: research,
    });
    expect(first.status).toBe('complete');
    expect(first.research?.origin).toBe('derived');
    const changed = observationsFromPulls(930001, [{ ...rows, rows: [{ ...rows.rows[0]!, oddsAmerican: 250 }] }]);
    await expect(finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [{ ...rows, rows: [{ ...rows.rows[0]!, oddsAmerican: 250 }] }],
      observationStore: observations,
      researchStore: research,
    })).rejects.toMatchObject({ code: 'conflict' });
    expect(changed[0]?.oddsAmerican).toBe(250);
    await expect(finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [{ ...rows, rows: [{ ...rows.rows[0]!, lineValue: '24.5' }] }],
      observationStore: observations,
      researchStore: research,
    })).rejects.toMatchObject({ message: expect.stringMatching(/dropped a source observation/) });
    const lateStore = new MemoryPropsObjectStore();
    const lateResearch = new MemoryPropsObjectStore();
    const original = await finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [rows],
      observationStore: lateStore,
      researchStore: lateResearch,
    });
    const latePull = pull({
      pullRunId: '11',
      coverage: 'archived',
      observedAt: '2026-12-15T20:00:00.000Z',
      rows: [{ ...rows.rows[0]!, playerId: 8, lineValue: '4.5' }],
    });
    const appended = await finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: ['10', '11'],
      pulls: [rows, latePull],
      observationStore: lateStore,
      researchStore: lateResearch,
    });
    expect(original.publication).toBe('created');
    expect(appended.publication).toBe('revised');
    expect(appended.observations).toBe(2);
    expect(lateStore.objects.size).toBe(3);
    expect(lateResearch.objects.size).toBe(3);
    const preserved = preserveResearchRows({
      game: GAME,
      closing: first.research!.closing,
      firstSeen: first.research!.firstSeen,
    });
    expect(preserved.sourceObjectSha256).toBeNull();
    expect(preserved.sourceCoverage).toBe('unavailable');
    const store = new MemoryPropsObjectStore();
    await publishResearchArtifact(store, preserved);
    const copied = await readResearchArtifact(store, GAME.gameId);
    expect(copied.artifact.provenance).toBe('relational_copy');
    expect(copied.artifact.sourceCoverage).toBe('unavailable');
    await expect(publishResearchArtifact(store, { ...first.research!, sourceObjectSha256: 'c'.repeat(64) })).rejects.toMatchObject({ code: 'conflict' });
  });
});

