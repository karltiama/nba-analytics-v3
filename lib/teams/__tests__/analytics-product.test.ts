import { describe, expect, it } from 'vitest';
import { countingPct, netRating, ratioPercent, trueShootingPct } from '@/lib/teams/analytics-metrics';

describe('analytics derived team metrics', () => {
  it('uses season makes over season attempts and leaves a missing input null', () => {
    expect(countingPct(8, 20)).toBe(40);
    expect(countingPct(8, 0)).toBeNull();
    expect(countingPct(null, 20)).toBeNull();
  });

  it('derives true shooting only when points, attempts, and free throws are present', () => {
    expect(trueShootingPct(22, 18, 5)).toBeCloseTo(22 / (2 * (18 + 0.44 * 5)) * 100);
    expect(trueShootingPct(22, 18, null)).toBeNull();
  });

  it('converts the stored effective-field-goal ratio to a percentage', () => {
    expect(ratioPercent(0.5078018212610425)).toBeCloseTo(50.78018212610425);
    expect(ratioPercent(null)).toBeNull();
  });

  it('does not invent a net rating from one side', () => {
    expect(netRating(114.2, 110.1)).toBeCloseTo(4.1);
    expect(netRating(114.2, null)).toBeNull();
  });
});
