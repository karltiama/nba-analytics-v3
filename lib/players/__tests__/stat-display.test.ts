import { describe, expect, it } from 'vitest';
import {
  formatNullableStat,
  formatShootingRatioPercent,
  formatStatDiffVsAvg,
  hasSummarySample,
  PLAYER_SEASON_SHOOTING_RATIO_SCALE,
  shootingRatioToPercent,
} from '../stat-display';

describe('formatShootingRatioPercent', () => {
  it('documents the season averages contract as a 0–1 ratio', () => {
    expect(PLAYER_SEASON_SHOOTING_RATIO_SCALE).toBe('ratio_0_1');
  });

  it('formats a mid-range ratio without double multiplication', () => {
    expect(shootingRatioToPercent(0.6)).toBe(60);
    expect(formatShootingRatioPercent(0.6)).toBe('60.0%');
  });

  it('preserves a valid zero percentage', () => {
    expect(formatShootingRatioPercent(0)).toBe('0.0%');
  });

  it('preserves unavailable statistics', () => {
    expect(formatShootingRatioPercent(null)).toBe('-');
    expect(formatShootingRatioPercent(undefined)).toBe('-');
  });

  it('rejects already-percent magnitudes instead of inferring units', () => {
    expect(shootingRatioToPercent(60)).toBeNull();
    expect(formatShootingRatioPercent(60)).toBe('-');
    expect(formatShootingRatioPercent(100)).toBe('-');
  });

  it('formats boundary ratios', () => {
    expect(formatShootingRatioPercent(1)).toBe('100.0%');
    expect(formatShootingRatioPercent(0.333)).toBe('33.3%');
  });
});

describe('formatNullableStat', () => {
  it('renders a real zero', () => {
    expect(formatNullableStat(0)).toBe('0.0');
  });

  it('renders missing sample as an em dash', () => {
    expect(formatNullableStat(null)).toBe('—');
    expect(formatNullableStat(undefined)).toBe('—');
  });
});

describe('formatStatDiffVsAvg', () => {
  it('returns null when either side is missing', () => {
    expect(formatStatDiffVsAvg(null, 20)).toBeNull();
    expect(formatStatDiffVsAvg(22, null)).toBeNull();
  });

  it('formats a real zero vs avg without inventing a sample', () => {
    expect(formatStatDiffVsAvg(0, 0)).toBe('0.0 vs avg');
  });
});

describe('hasSummarySample', () => {
  it('is false when avg is null', () => {
    expect(hasSummarySample({ avg: null })).toBe(false);
  });

  it('is true for a real zero average', () => {
    expect(hasSummarySample({ avg: 0 })).toBe(true);
  });
});
