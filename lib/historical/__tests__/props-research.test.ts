import { describe, expect, it } from 'vitest';
import type { PropsObservationV1 } from '@/lib/historical/props-observation';
import {
  materializeResearch,
  preserveResearchRows,
  PROPS_RESEARCH_SCHEMA,
  type ResearchGame,
} from '@/lib/historical/props-research';
import { MemoryPropsObjectStore } from '@/lib/historical/props-observation-archive';
import { publishResearchArtifact, readResearchArtifact, researchPointerKey } from '@/lib/historical/props-research-archive';

const GAME: ResearchGame = {
  gameId: '21710001',
  season: '2026',
  startTime: '2026-12-15T23:00:00.000Z',
  status: 'Final',
};

function obs(partial: Partial<PropsObservationV1> & Pick<PropsObservationV1, 'id' | 'playerId' | 'lineValue' | 'side'>): PropsObservationV1 {
  return {
    schema: 'props-observations.v1',
    gameId: 21710001,
    playerName: 'A',
    teamId: 1,
    sportsbook: 'betparx',
    propType: 'points',
    marketType: 'over_under',
    oddsAmerican: -110,
    oddsDecimal: '1.91',
    impliedProbability: '0.52',
    fetchedAt: '2026-12-15T22:48:00.000Z',
    observedAt: '2026-12-15T22:48:00.000Z',
    observationClock: 'RESPONSE_RECEIVED',
    pullRunId: '100',
    ...partial,
  };
}

describe('props-research.v2 fixed-threshold identity', () => {
  it('keeps legitimate alternate lines at one instant as separate research markets', () => {
    const ready = materializeResearch({
      game: GAME,
      sourceObjectSha256: 'a'.repeat(64),
      sourceObservationChecksum: 'b'.repeat(64),
      observations: [
        obs({ id: '1', playerId: 7, side: 'over', lineValue: '4.5', oddsAmerican: -120 }),
        obs({ id: '2', playerId: 7, side: 'over', lineValue: '14.5', oddsAmerican: -110 }),
        obs({ id: '3', playerId: 7, side: 'over', lineValue: '15.5', oddsAmerican: 100 }),
      ],
    });
    expect(ready.status).toBe('ready');
    if (ready.status !== 'ready') return;
    expect(ready.artifact.schema).toBe(PROPS_RESEARCH_SCHEMA);
    expect(ready.artifact.marketIdentity).toBe('fixed_threshold');
    expect(ready.artifact.canonicalMainSelection).toBe('unavailable');
    expect(ready.artifact.completeness).toBe('complete');
    expect(ready.artifact.closingCount).toBe(3);
    expect(ready.artifact.firstSeenCount).toBe(3);
    expect(ready.artifact.unresolvedClosing).toEqual([]);
    expect(ready.artifact.closing.map((row) => row.lineValue).sort()).toEqual(['14.5', '15.5', '4.5']);
  });

  it('keeps multiple alternate lines in one pull and collapses identical repeats', () => {
    const ready = materializeResearch({
      game: GAME,
      sourceObjectSha256: 'a'.repeat(64),
      sourceObservationChecksum: 'b'.repeat(64),
      observations: [
        obs({ id: '1', playerId: 7, side: 'under', lineValue: '14.5', oddsAmerican: -105 }),
        obs({ id: '2', playerId: 7, side: 'under', lineValue: '3.5', oddsAmerican: -130 }),
        obs({ id: '3', playerId: 7, side: 'under', lineValue: '14.5', oddsAmerican: -105 }),
      ],
    });
    expect(ready.status).toBe('ready');
    if (ready.status !== 'ready') return;
    expect(ready.artifact.completeness).toBe('complete');
    expect(ready.artifact.closingCount).toBe(2);
    expect(ready.artifact.closing.find((row) => row.lineValue === '14.5')?.sourceObservationId).toBe('1');
  });

  it('tracks fixed-threshold odds movement and main-line threshold changes as separate markets', () => {
    const ready = materializeResearch({
      game: GAME,
      sourceObjectSha256: 'a'.repeat(64),
      sourceObservationChecksum: 'b'.repeat(64),
      observations: [
        obs({ id: '1', playerId: 7, side: 'over', lineValue: '20.5', oddsAmerican: -110, pullRunId: '10', observedAt: '2026-12-15T20:00:00.000Z', fetchedAt: '2026-12-15T20:00:00.000Z' }),
        obs({ id: '2', playerId: 7, side: 'over', lineValue: '20.5', oddsAmerican: -115, pullRunId: '20', observedAt: '2026-12-15T22:48:00.000Z', fetchedAt: '2026-12-15T22:48:00.000Z' }),
        obs({ id: '3', playerId: 7, side: 'over', lineValue: '21.5', oddsAmerican: -110, pullRunId: '20', observedAt: '2026-12-15T22:48:00.000Z', fetchedAt: '2026-12-15T22:48:00.000Z' }),
      ],
    });
    expect(ready.status).toBe('ready');
    if (ready.status !== 'ready') return;
    const close205 = ready.artifact.closing.find((row) => row.lineValue === '20.5');
    const open205 = ready.artifact.firstSeen.find((row) => row.lineValue === '20.5');
    expect(open205?.oddsAmerican).toBe(-110);
    expect(close205?.oddsAmerican).toBe(-115);
    expect(ready.artifact.closing.find((row) => row.lineValue === '21.5')?.oddsAmerican).toBe(-110);
  });

  it('excludes milestone markets and leaves canonical main unavailable without fabricating it', () => {
    const ready = materializeResearch({
      game: GAME,
      sourceObjectSha256: 'a'.repeat(64),
      sourceObservationChecksum: 'b'.repeat(64),
      observations: [
        obs({ id: '1', playerId: 7, side: 'over', lineValue: '10.5', marketType: 'milestone' }),
        obs({ id: '2', playerId: 7, side: 'over', lineValue: '20.5', marketType: 'over_under' }),
      ],
    });
    expect(ready.status).toBe('ready');
    if (ready.status !== 'ready') return;
    expect(ready.artifact.closingCount).toBe(1);
    expect(ready.artifact.closing[0]?.lineValue).toBe('20.5');
    expect(ready.artifact.canonicalMainSelection).toBe('unavailable');
    expect(ready.artifact.canonicalMainSelectionReason).toBe('provider_does_not_certify_main_line');
  });

  it('keeps genuine conflicting prices for the same exact observation identity unresolved', () => {
    const ready = materializeResearch({
      game: GAME,
      sourceObjectSha256: 'a'.repeat(64),
      sourceObservationChecksum: 'b'.repeat(64),
      observations: [
        obs({ id: '1', playerId: 7, side: 'over', lineValue: '20.5', oddsAmerican: -110 }),
        obs({ id: '2', playerId: 7, side: 'over', lineValue: '20.5', oddsAmerican: -120 }),
      ],
    });
    expect(ready.status).toBe('ready');
    if (ready.status !== 'ready') return;
    expect(ready.artifact.completeness).toBe('ambiguous');
    expect(ready.artifact.unresolvedClosing).toEqual(['7|betparx|points|over|20.5']);
    expect(ready.artifact.unresolvedFirstSeen).toEqual(['7|betparx|points|over|20.5']);
    expect(ready.artifact.closingCount).toBe(0);
  });

  it('selects first-seen and closing across pulls and marks withdrawn thresholds separately', () => {
    const ready = materializeResearch({
      game: GAME,
      sourceObjectSha256: 'a'.repeat(64),
      sourceObservationChecksum: 'b'.repeat(64),
      observations: [
        obs({ id: '1', playerId: 7, side: 'over', lineValue: '19.5', pullRunId: '10', observedAt: '2026-12-15T20:00:00.000Z', fetchedAt: '2026-12-15T20:00:00.000Z' }),
        obs({ id: '2', playerId: 7, side: 'over', lineValue: '20.5', pullRunId: '20', observedAt: '2026-12-15T22:48:00.000Z', fetchedAt: '2026-12-15T22:48:00.000Z' }),
      ],
    });
    expect(ready.status).toBe('ready');
    if (ready.status !== 'ready') return;
    expect(ready.artifact.firstSeen.find((row) => row.lineValue === '19.5')?.pullRunId).toBe('10');
    expect(ready.artifact.closing.find((row) => row.lineValue === '19.5')?.pullRunId).toBe('10');
    expect(ready.artifact.closing.find((row) => row.lineValue === '20.5')?.pullRunId).toBe('20');
  });

  it('publishes idempotently under v2 and preserves incomplete metadata for relational copies', async () => {
    const store = new MemoryPropsObjectStore();
    const ready = materializeResearch({
      game: GAME,
      sourceObjectSha256: 'a'.repeat(64),
      sourceObservationChecksum: 'b'.repeat(64),
      observations: [obs({ id: '1', playerId: 7, side: 'over', lineValue: '20.5' })],
    });
    expect(ready.status).toBe('ready');
    if (ready.status !== 'ready') return;
    const first = await publishResearchArtifact(store, ready.artifact);
    expect(first.status).toBe('created');
    expect(store.objects.has(researchPointerKey(GAME.gameId))).toBe(true);
    const again = await publishResearchArtifact(store, ready.artifact);
    expect(again.status).toBe('idempotent');
    const preserved = preserveResearchRows({
      game: GAME,
      closing: ready.artifact.closing,
      firstSeen: ready.artifact.firstSeen,
    });
    expect(preserved.sourceCoverage).toBe('unavailable');
    expect(preserved.canonicalMainSelection).toBe('unavailable');
    const copyStore = new MemoryPropsObjectStore();
    await publishResearchArtifact(copyStore, preserved);
    const read = await readResearchArtifact(copyStore, GAME.gameId);
    expect(read.artifact.schema).toBe(PROPS_RESEARCH_SCHEMA);
    expect(read.artifact.provenance).toBe('relational_copy');
  });
});
