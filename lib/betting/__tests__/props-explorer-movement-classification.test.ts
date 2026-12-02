import { describe, expect, it } from 'vitest';

import {
  classifyCurrentMovement,
  computeMovement,
  movementLabel,
  movementSummary,
  type MovementObservation,
} from '@/lib/betting/props-explorer-movement';

function pair(at: string, line: number, over: number, under: number): MovementObservation[] {
  return [
    { side: 'over', lineValue: line, oddsAmerican: over, oddsDecimal: null, observedAt: at },
    { side: 'under', lineValue: line, oddsAmerican: under, oddsDecimal: null, observedAt: at },
  ];
}

const row = { side: 'over', lineValue: 17.5, oddsAmerican: -115, oddsDecimal: null };

describe('current movement classification', () => {
  it('keeps identical odds flat', () => {
    const movement = computeMovement(row, [
      ...pair('2026-12-02T16:02:51.235Z', 17.5, -115, -115),
      ...pair('2026-12-02T16:45:54.296Z', 17.5, -115, -115),
    ]);
    const classified = classifyCurrentMovement(movement);
    expect(classified.movementAvailability).toBe('flat');
    expect(classified.movement?.direction).toBe('flat');
    expect(movementLabel(classified.movement)).toBeNull();
  });

  it('keeps a sub-threshold American price change and does not call it flat', () => {
    const movement = computeMovement(
      { side: 'over', lineValue: 17.5, oddsAmerican: -115, oddsDecimal: null },
      [
        ...pair('2026-12-02T16:02:51.235Z', 17.5, -118, -104),
        ...pair('2026-12-02T16:45:54.296Z', 17.5, -115, -107),
      ]
    );
    const classified = classifyCurrentMovement(movement);
    expect(classified.movementAvailability).toBe('price_changed');
    expect(classified.movement?.direction).toBe('flat');
    expect(classified.movement?.openOddsAmerican).toBe(-118);
    expect(classified.movement?.points.map((point) => point.oddsAmerican)).toEqual([-118, -115]);
    expect(movementLabel(classified.movement)).toBe('−118 → −115');
    expect(movementSummary(classified.movement, 'over')).toContain('under the one-point significance line');
  });

  it('keeps a one-point implied move as significant directional movement', () => {
    const movement = computeMovement(
      { side: 'over', lineValue: 15.5, oddsAmerican: -130, oddsDecimal: null },
      [
        ...pair('2026-12-02T16:02:51.235Z', 15.5, -103, -130),
        ...pair('2026-12-02T16:45:54.296Z', 15.5, -130, -105),
      ]
    );
    const classified = classifyCurrentMovement(movement);
    expect(classified.movementAvailability).toBe('odds_changed');
    expect(classified.movement?.direction).toBe('toward');
  });

  it('classifies a main-line change separately from the price', () => {
    const movement = computeMovement(
      { side: 'over', lineValue: 19.5, oddsAmerican: -110, oddsDecimal: null },
      [
        ...pair('2026-12-02T16:02:51.235Z', 18.5, -110, -110),
        ...pair('2026-12-02T16:45:54.296Z', 19.5, -110, -110),
      ]
    );
    expect(classifyCurrentMovement(movement).movementAvailability).toBe('line_changed');
  });

  it('reports insufficient history when there is no earlier observation', () => {
    const movement = computeMovement(row, pair('2026-12-02T16:45:54.296Z', 17.5, -115, -115));
    expect(classifyCurrentMovement(movement)).toEqual({ movement: null, movementAvailability: 'insufficient' });
  });
});
