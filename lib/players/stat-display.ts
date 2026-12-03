/**
 * Shared display helpers for nullable player trend stats.
 * Distinguishes missing sample from a real statistical zero.
 */

/**
 * `analytics.player_season_averages.fg_pct` / `fg3_pct` / `ft_pct` are stored as
 * made/attempted ratios on [0, 1] (see scripts/compute-player-season-averages.ts).
 * Product display is 0–100 with a % suffix. Callers must pass that ratio scale;
 * this helper does not infer units from magnitude (e.g. 60 is rejected, not treated as 60%).
 */
export const PLAYER_SEASON_SHOOTING_RATIO_SCALE = 'ratio_0_1' as const;

export function ratioOnUnitInterval(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Convert a known 0–1 shooting ratio to a 0–100 percentage number. */
export function shootingRatioToPercent(
  ratio: number | null | undefined
): number | null {
  if (ratio == null) return null;
  const n = Number(ratio);
  if (!ratioOnUnitInterval(n)) return null;
  return n * 100;
}

/** Format a known 0–1 shooting ratio for UI. Preserves 0%; blanks null/invalid. */
export function formatShootingRatioPercent(
  ratio: number | null | undefined,
  digits = 1
): string {
  const pct = shootingRatioToPercent(ratio);
  if (pct == null) return '-';
  return `${pct.toFixed(digits)}%`;
}

export function formatNullableStat(
  value: number | null | undefined,
  digits = 1
): string {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return Number(value).toFixed(digits);
}

export function formatStatDiffVsAvg(
  value: number | null | undefined,
  avg: number | null | undefined,
  digits = 1
): string | null {
  if (value == null || avg == null) return null;
  const v = Number(value);
  const a = Number(avg);
  if (!Number.isFinite(v) || !Number.isFinite(a)) return null;
  const diff = v - a;
  const sign = diff > 0 ? '+' : '';
  return `${sign}${diff.toFixed(digits)} vs avg`;
}

export function hasSummarySample(summary: {
  avg: number | null;
}): boolean {
  return summary.avg != null && Number.isFinite(summary.avg);
}
