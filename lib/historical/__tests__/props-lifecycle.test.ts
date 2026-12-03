import path from 'node:path';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryPropsObjectStore, publishGameArchive } from '@/lib/historical/props-observation-archive';
import { claimPublicationOwner } from '@/lib/historical/props-publication-owner';
import { preserveResearchRows, type ResearchGame } from '@/lib/historical/props-research';
import {
  CANONICAL_CLOSING_END_MINUTES,
  CANONICAL_CLOSING_START_MINUTES,
  finalizeHistoricalGame,
  finalizationStatus,
  observationsFromPulls,
  type ArchivedPull,
} from '@/lib/historical/props-lifecycle';
import { CLOSING_END_MINUTES, CLOSING_START_MINUTES } from '../../../lambda/player-props-snapshot/src/game-discovery';
import { publishResearchArtifact, readResearchArtifact, researchPointerKey } from '@/lib/historical/props-research-archive';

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
    const closing = pull({
      pullRunId: '1',
      coverage: 'archived',
      universe: 'closing',
      observedAt: '2026-12-15T22:48:00.000Z',
      rows: [{
        playerId: 7, playerName: 'A', teamId: 1, sportsbook: 'draftkings', propType: 'points', marketType: 'over_under', side: 'over', lineValue: '20.5', oddsAmerican: -110, oddsDecimal: '1.91', impliedProbability: '0.52', rawJsonPresent: true,
      }],
    });
    expect(finalizationStatus({ gameStatus: 'Scheduled', startTime: GAME.startTime, requiredPullIds: ['1'], pulls: [], observationCount: 0 })).toBe('ineligible');
    expect(finalizationStatus({ gameStatus: 'Final', startTime: GAME.startTime, requiredPullIds: [], pulls: [], observationCount: 0 })).toBe('incomplete');
    expect(finalizationStatus({ gameStatus: 'Final', startTime: GAME.startTime, requiredPullIds: ['1'], pulls: [pull({ pullRunId: '1', coverage: 'pending' })], observationCount: 0 })).toBe('pending');
    expect(finalizationStatus({ gameStatus: 'Final', startTime: GAME.startTime, requiredPullIds: ['1'], pulls: [pull({ pullRunId: '1', coverage: 'failed' })], observationCount: 0 })).toBe('incomplete');
    expect(finalizationStatus({ gameStatus: 'Final', startTime: GAME.startTime, requiredPullIds: ['1'], pulls: [pull({ pullRunId: '1', coverage: 'archived', rows: [] })], observationCount: 0 })).toBe('empty');
    expect(finalizationStatus({
      gameStatus: 'Final',
      startTime: GAME.startTime,
      requiredPullIds: ['1'],
      pulls: [closing, pull({ pullRunId: '2', coverage: 'failed' })],
      observationCount: 1,
    })).toBe('incomplete');
    expect(finalizationStatus({
      gameStatus: 'Final',
      startTime: GAME.startTime,
      requiredPullIds: ['1'],
      pulls: [closing, pull({ pullRunId: '2', coverage: 'post_tip' })],
      observationCount: 1,
    })).toBe('complete');
    expect(finalizationStatus({
      gameStatus: 'Final',
      startTime: GAME.startTime,
      requiredPullIds: ['1'],
      pulls: [pull({ ...closing, universe: 'broad' })],
      observationCount: 1,
    })).toBe('missing_close');
    expect(finalizationStatus({
      gameStatus: 'Final',
      startTime: GAME.startTime,
      requiredPullIds: ['1'],
      pulls: [pull({ ...closing, observedAt: '2026-12-15T18:00:00.000Z' })],
      observationCount: 1,
    })).toBe('outside_window');
    expect(finalizationStatus({
      gameStatus: 'Final',
      startTime: GAME.startTime,
      requiredPullIds: ['1'],
      pulls: [pull({ ...closing, observationClock: null, readProblem: 'invalid_clock', coverage: 'failed' })],
      observationCount: 0,
    })).toBe('invalid_clock');
    expect(CANONICAL_CLOSING_START_MINUTES).toBe(CLOSING_START_MINUTES);
    expect(CANONICAL_CLOSING_END_MINUTES).toBe(CLOSING_END_MINUTES);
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
      universe: 'closing',
      observedAt: '2026-12-15T22:48:00.000Z',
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
    const researchPointer = Buffer.from(research.objects.get(researchPointerKey(GAME.gameId))!.body);
    const observationBodies = [...observations.objects.values()].map((object) => Buffer.from(object.body));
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
    expect(Buffer.compare(research.objects.get(researchPointerKey(GAME.gameId))!.body, researchPointer)).toBe(0);
    const afterBodies = [...observations.objects.values()].map((object) => object.body);
    for (const body of observationBodies) {
      expect(afterBodies.some((candidate) => Buffer.compare(candidate, body) === 0)).toBe(true);
    }
    const same = await finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [rows],
      observationStore: observations,
      researchStore: research,
    });
    expect(same.publication).toBe('idempotent');
    expect(same.research?.closing[0]).toMatchObject({ oddsAmerican: -110, lineValue: '20.5' });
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
    expect(lateResearch.objects.size).toBe(4);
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

  it('recovers a research publication that stopped after the observation archive', async () => {
    const observations = new MemoryPropsObjectStore();
    const research = new MemoryPropsObjectStore();
    const rows = pull({
      pullRunId: '10',
      coverage: 'archived',
      universe: 'closing',
      observedAt: '2026-12-15T22:48:00.000Z',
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
    await claimPublicationOwner(research, GAME.gameId, 'research');
    await publishGameArchive(observations, observationsFromPulls(930001, [rows]));
    const before = Buffer.from(observations.objects.values().next().value!.body);
    const recovered = await finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [rows],
      observationStore: observations,
      researchStore: research,
    });
    expect(recovered.status).toBe('complete');
    expect(recovered.publication).toBe('created');
    expect(Buffer.compare(observations.objects.values().next().value!.body, before)).toBe(0);
    const again = await finalizeHistoricalGame({
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [rows],
      observationStore: observations,
      researchStore: research,
    });
    expect(again.publication).toBe('idempotent');
  });
});

