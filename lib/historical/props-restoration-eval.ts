/**
 * Scores preserved closing lines with relational outcomes.
 * A null decision clock stays null. A missing stat stays null. A push is not a win.
 * Source coverage stays unavailable and does not erase an eligible outcome.
 */
import { betWon } from '@/lib/historical/props-research';
import type { SourceRestorationArtifact } from '@/lib/historical/props-source-restoration';
import type { RestorationOrigin } from '@/lib/historical/props-restoration-product';

export type PlayerOutcomeFixture = {
  gameId: string;
  playerId: string;
  pts: number | null;
  reb: number | null;
  ast: number | null;
  threes: number | null;
  pra: number | null;
  pa: number | null;
  pr: number | null;
  ra: number | null;
};

export type EvalExclusion = 'ambiguous_decision_clock' | 'missing_outcome' | 'null_statistic' | 'unsupported_market' | 'unsupported_side';

export type ScoredRestorationRow = {
  gameId: string;
  playerId: string;
  playerName: string | null;
  sportsbook: string | null;
  propType: string | null;
  side: string | null;
  lineValue: number | null;
  decisionAt: string;
  decisionClock: string | null;
  oddsAmerican: number | null;
  oddsDecimal: number | null;
  impliedProbability: number | null;
  statActual: number | null;
  betWon: boolean | null;
  origin: RestorationOrigin;
  decisionValid: boolean;
  observationCoverage: 'unavailable';
  timingEligible: boolean;
  outcomeAvailable: boolean;
  exclusion: EvalExclusion | null;
};

export function statActualForProp(propType: string, outcome: PlayerOutcomeFixture): number | null | undefined {
  switch (propType.trim().toLowerCase()) {
    case 'points':
    case 'pts':
      return outcome.pts;
    case 'rebounds':
    case 'reb':
      return outcome.reb;
    case 'assists':
    case 'ast':
      return outcome.ast;
    case 'threes':
      return outcome.threes;
    case 'points_rebounds_assists':
    case 'pra':
      return outcome.pra;
    case 'points_assists':
    case 'pa':
      return outcome.pa;
    case 'points_rebounds':
    case 'pr':
      return outcome.pr;
    case 'rebounds_assists':
    case 'ra':
      return outcome.ra;
    default:
      return undefined;
  }
}

export function scorePreservedClosings(input: {
  rows: Array<{
    gameId: string;
    playerId: string;
    playerName: string | null;
    sportsbook: string | null;
    propType: string | null;
    side: string | null;
    lineValue: number | null;
    decisionAt: string;
    decisionClock: string | null;
    oddsAmerican: number | null;
    oddsDecimal: number | null;
    impliedProbability: number | null;
    origin: RestorationOrigin;
  }>;
  outcomes: readonly PlayerOutcomeFixture[];
}): { rows: ScoredRestorationRow[]; sampleComplete: boolean; scored: number; excluded: Array<{ playerId: string; propType: string | null; reason: EvalExclusion }> } {
  const outcomes = new Map(input.outcomes.map((outcome) => [`${outcome.gameId}:${outcome.playerId}`, outcome]));
  const excluded: Array<{ playerId: string; propType: string | null; reason: EvalExclusion }> = [];
  const rows = input.rows.map((row) => {
    const outcome = outcomes.get(`${row.gameId}:${row.playerId}`);
    const mapped = row.propType == null || !outcome ? undefined : statActualForProp(row.propType, outcome);
    let exclusion: EvalExclusion | null = null;
    if (row.decisionClock == null) exclusion = 'ambiguous_decision_clock';
    else if (!outcome) exclusion = 'missing_outcome';
    else if (mapped === undefined) exclusion = 'unsupported_market';
    else if (mapped == null) exclusion = 'null_statistic';
    else if (row.side == null || !['over', 'under'].includes(row.side.toLowerCase())) exclusion = 'unsupported_side';
    if (exclusion) excluded.push({ playerId: row.playerId, propType: row.propType, reason: exclusion });
    const statActual = typeof mapped === 'number' ? mapped : null;
    const won = exclusion || row.lineValue == null || row.side == null ? null : betWon(row.side, String(row.lineValue), statActual);
    return {
      ...row,
      statActual,
      betWon: won,
      decisionValid: true,
      observationCoverage: 'unavailable' as const,
      timingEligible: row.decisionClock != null,
      outcomeAvailable: outcome != null && mapped != null,
      exclusion,
    };
  });
  return {
    rows,
    sampleComplete: rows.length > 0 && excluded.length === 0,
    scored: rows.filter((row) => row.exclusion == null && row.betWon != null).length,
    excluded,
  };
}

export function artifactHasSnapshots(artifact: SourceRestorationArtifact): boolean {
  return artifact.snapshots.rowCount > 0;
}
