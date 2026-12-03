/** Stored effective-field-goal ratios are 0–1. Product percentages are 0–100. */
export function ratioPercent(ratio: number | null): number | null {
  if (ratio == null) return null;
  return ratio * 100;
}

/** Season makes divided by season attempts, as a 0–100 percentage. */
export function countingPct(made: number | null, attempted: number | null): number | null {
  if (made == null || attempted == null || attempted <= 0) return null;
  return (made / attempted) * 100;
}

/**
 * True shooting from per-game averages of the same games:
 * points / (2 * (FGA + 0.44 * FTA)).
 */
export function trueShootingPct(
  points: number | null,
  fga: number | null,
  fta: number | null
): number | null {
  if (points == null || fga == null || fta == null) return null;
  const denominator = 2 * (fga + 0.44 * fta);
  if (denominator <= 0) return null;
  return (points / denominator) * 100;
}

export function netRating(offense: number | null, defense: number | null): number | null {
  if (offense == null || defense == null) return null;
  return offense - defense;
}
