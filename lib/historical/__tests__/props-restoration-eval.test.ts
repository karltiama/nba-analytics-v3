import { describe, expect, it } from 'vitest';
import { scorePreservedClosings, statActualForProp, type PlayerOutcomeFixture } from '@/lib/historical/props-restoration-eval';

const outcome: PlayerOutcomeFixture = {
  gameId: '940001',
  playerId: '17',
  pts: 22,
  reb: 5,
  ast: 4,
  threes: 2,
  pra: 31,
  pa: 26,
  pr: 27,
  ra: 9,
};

function row(partial: { propType?: string; side?: string; lineValue?: number; decisionClock?: string | null; playerId?: string }) {
  return {
    gameId: '940001',
    playerId: partial.playerId ?? '17',
    playerName: 'Neto',
    sportsbook: 'draftkings',
    propType: partial.propType ?? 'points',
    side: partial.side ?? 'over',
    lineValue: partial.lineValue ?? 20.5,
    decisionAt: '2026-10-21T23:00:00.000Z',
    decisionClock: partial.decisionClock === undefined ? '2026-10-21T23:00:00.000Z' : partial.decisionClock,
    oddsAmerican: -110,
    oddsDecimal: 1.91,
    impliedProbability: 0.524,
    origin: 'preserved_research' as const,
  };
}

describe('preserved evaluation parity', () => {
  it('scores over, under, and a push with the research view rule', () => {
    const scored = scorePreservedClosings({
      rows: [
        row({ side: 'over', lineValue: 20.5 }),
        row({ side: 'under', lineValue: 20.5 }),
        row({ side: 'over', lineValue: 22 }),
        row({ propType: 'pra', side: 'over', lineValue: 30.5 }),
      ],
      outcomes: [outcome],
    });
    expect(scored.rows.map((item) => item.betWon)).toEqual([true, false, false, true]);
    expect(scored.rows[3]?.statActual).toBe(31);
    expect(scored.sampleComplete).toBe(true);
    expect(scored.rows.every((item) => item.observationCoverage === 'unavailable' && item.decisionValid)).toBe(true);
  });

  it('keeps the closing and names the reason when the sample is incomplete', () => {
    const scored = scorePreservedClosings({
      rows: [
        row({ decisionClock: null }),
        row({ playerId: '18' }),
        row({ propType: 'steals' }),
        row({ propType: 'rebounds' }),
      ],
      outcomes: [{ ...outcome, reb: null }],
    });
    expect(scored.rows).toHaveLength(4);
    expect(scored.excluded.map((item) => item.reason)).toEqual([
      'ambiguous_decision_clock',
      'missing_outcome',
      'unsupported_market',
      'null_statistic',
    ]);
    expect(scored.sampleComplete).toBe(false);
    expect(scored.scored).toBe(0);
    expect(statActualForProp('points_rebounds_assists', outcome)).toBe(31);
    expect(statActualForProp('double_double', outcome)).toBeUndefined();
  });
});
