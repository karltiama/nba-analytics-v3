/**
 * Fetches last-10 and season stats for a player for use by the prop probability model.
 *
 * Fail-closed for the active analytics season: never silently uses prior-season rows
 * or fabricates L10 / sample counts when active-season data is missing.
 * L5/L10 use the same played-counting contract as player-page recent form
 * (`isPlayedCountingLog`): DNP / zero-minute nonparticipation is excluded;
 * legitimate scoreless appearances remain. Retrieval overshoots the window so a
 * DNP inside the newest raw N cannot starve older eligible games.
 */

import { getAnalyticsPlayerSeasonStats, getAnalyticsPlayerGames } from '@/lib/players/analytics-queries';
import { isPlayedCountingLog } from '@/lib/players/recent-windows';
import type { GameLog } from '@/lib/players/types';
import { getAnalyticsSeason } from '@/lib/season';
import {
  buildStabilitySignals,
  neutralStabilitySignals,
  propTypeToStatKey,
  type PropStatSeriesKey,
  type StabilitySignals,
  isComboPropType,
} from '@/lib/betting/track-b1-policy';

/** Same overshoot as `getAnalyticsRecentForm` so L10 can refill after DNP exclusion. */
export const MODEL_INPUT_FETCH_LIMIT = 40;
export const MODEL_INPUT_L10_LIMIT = 10;
export const MODEL_INPUT_L5_LIMIT = 5;

/** Same as `propTypeToStatKey` — use to know if a slip leg’s prop text maps to the EV model. */
export function resolvePropStatKey(propType: string): PropStatSeriesKey | null {
  return propTypeToStatKey(propType);
}

export interface ModelInputStats {
  pts: number;
  reb: number;
  ast: number;
  threes: number;
  pra: number;
  pa: number;
  pr: number;
  ra: number;
}

export interface ModelInputStatsExt {
  last5: ModelInputStats;
  std10: ModelInputStats;
}

export interface PropModelStabilityMeta {
  /** Precomputed stability per stat series (aligned with `ext.std10` keys). */
  signalsByStat: Record<PropStatSeriesKey, StabilitySignals>;
}

export interface PlayerPropModelInputs {
  last10: ModelInputStats;
  season: ModelInputStats;
  ext: ModelInputStatsExt;
  meta: PropModelStabilityMeta;
  /** Active analytics season start year used for these inputs. */
  seasonKey: string;
  /** Completed Final games in the active season that fed L10/L5 (real count, never padded). */
  sampleGamesUsed: number;
  /** Season games_played from player_season_averages for the active season. */
  seasonGamesPlayed: number;
  /** Newest-first ids of the Final logs that fed the L10 window. */
  l10GameIds: string[];
  /** Start time of the newest Final log in that window. Not a row-update timestamp. */
  latestInputGameStartTime: string | null;
}

const STABILITY_STAT_KEYS: PropStatSeriesKey[] = [
  'pts',
  'reb',
  'ast',
  'threes',
  'pra',
  'pa',
  'pr',
  'ra',
];

function buildMetaFromGames(games: GameLog[]): PropModelStabilityMeta {
  const signalsByStat = {} as Record<PropStatSeriesKey, StabilitySignals>;
  for (const k of STABILITY_STAT_KEYS) {
    signalsByStat[k] = buildStabilitySignals(games, k);
  }
  return { signalsByStat };
}

/** Combo flag for a prop_type string (re-export for callers that avoid importing policy). */
export function getComboPropInfo(propType: string): { isCombo: boolean } {
  return { isCombo: isComboPropType(propType) };
}

function avg(values: (number | null)[]): number {
  const valid = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (valid.length === 0) return 0;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
}

function stddev(values: (number | null)[]): number {
  const valid = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (valid.length < 2) return 0;
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const variance = valid.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (valid.length - 1);
  return Math.sqrt(Math.max(variance, 0));
}

/** Sum only when every part is present; missing stays missing (not coerced to zero). */
function sumPresent(values: Array<number | null | undefined>): number | null {
  let total = 0;
  for (const value of values) {
    if (value == null || !Number.isFinite(value)) return null;
    total += value;
  }
  return total;
}

function windowStats(games: readonly GameLog[]): ModelInputStats {
  return {
    pts: avg(games.map((g) => g.points)),
    reb: avg(games.map((g) => g.rebounds)),
    ast: avg(games.map((g) => g.assists)),
    threes: avg(games.map((g) => g.three_pointers_made)),
    pra: avg(games.map((g) => sumPresent([g.points, g.rebounds, g.assists]))),
    pa: avg(games.map((g) => sumPresent([g.points, g.assists]))),
    pr: avg(games.map((g) => sumPresent([g.points, g.rebounds]))),
    ra: avg(games.map((g) => sumPresent([g.rebounds, g.assists]))),
  };
}

function windowStdDev(games: readonly GameLog[]): ModelInputStats {
  return {
    pts: stddev(games.map((g) => g.points)),
    reb: stddev(games.map((g) => g.rebounds)),
    ast: stddev(games.map((g) => g.assists)),
    threes: stddev(games.map((g) => g.three_pointers_made)),
    pra: stddev(games.map((g) => sumPresent([g.points, g.rebounds, g.assists]))),
    pa: stddev(games.map((g) => sumPresent([g.points, g.assists]))),
    pr: stddev(games.map((g) => sumPresent([g.points, g.rebounds]))),
    ra: stddev(games.map((g) => sumPresent([g.rebounds, g.assists]))),
  };
}

/**
 * Newest eligible played Finals first. `asOf` drops logs that start after the
 * evaluation cutoff so historical as-of calculations cannot see later games.
 * Does not invent games when fewer than `limit` played rows exist.
 */
export function selectPlayedModelGames(
  games: readonly GameLog[],
  options?: { asOf?: string; limit?: number }
): GameLog[] {
  const limit = options?.limit ?? MODEL_INPUT_L10_LIMIT;
  const asOf = options?.asOf;
  const seen = new Set<string>();
  return games
    .map((game, index) => ({ game, index }))
    .filter(({ game }) =>
      isPlayedCountingLog({
        points: game.points,
        rebounds: game.rebounds,
        assists: game.assists,
        minutes: game.minutes,
        fieldGoalsAttempted: game.field_goals_attempted,
        threePointersMade: game.three_pointers_made,
        freeThrowsAttempted: game.free_throws_attempted,
      })
    )
    .filter(({ game }) => asOf == null || !game.start_time || game.start_time <= asOf)
    .sort((left, right) => {
      const byTime = (right.game.start_time || '').localeCompare(left.game.start_time || '');
      if (byTime !== 0) return byTime;
      if (left.game.start_time || right.game.start_time) {
        return right.game.game_id.localeCompare(left.game.game_id);
      }
      return left.index - right.index;
    })
    .filter(({ game }) => {
      if (seen.has(game.game_id)) return false;
      seen.add(game.game_id);
      return true;
    })
    .slice(0, limit)
    .map(({ game }) => game);
}

/**
 * Returns last10 and season averages for pts, reb, ast, threes, pra for the **active**
 * analytics season only. Returns `null` when that season has no usable stats/games
 * (fail-closed — no prior-season fallback, no invented L10).
 */
export async function getPlayerPropModelInputs(
  playerId: string,
  options?: { asOf?: string }
): Promise<PlayerPropModelInputs | null> {
  const seasonKey = getAnalyticsSeason();
  const [seasonStats, gamesData] = await Promise.all([
    getAnalyticsPlayerSeasonStats(playerId, seasonKey),
    getAnalyticsPlayerGames(playerId, seasonKey, MODEL_INPUT_FETCH_LIMIT),
  ]);

  const rawGames = gamesData.games ?? [];
  const games = selectPlayedModelGames(rawGames, {
    asOf: options?.asOf,
    limit: MODEL_INPUT_L10_LIMIT,
  });
  const seasonGamesPlayed = seasonStats.games_played ?? seasonStats.games_active ?? 0;

  // Fail closed: need active-season averages and at least one played Final for L-window stats.
  if (!seasonGamesPlayed || seasonGamesPlayed <= 0 || games.length === 0) {
    return null;
  }

  const gp = seasonGamesPlayed;
  const seasonPts = seasonStats.avg_points ?? 0;
  const seasonReb = seasonStats.avg_rebounds ?? 0;
  const seasonAst = seasonStats.avg_assists ?? 0;
  const seasonThrees = (seasonStats.total_3pm ?? 0) / gp;
  const seasonPra = seasonPts + seasonReb + seasonAst;
  const seasonPa = seasonPts + seasonAst;
  const seasonPr = seasonPts + seasonReb;
  const seasonRa = seasonReb + seasonAst;

  const season: ModelInputStats = {
    pts: seasonPts,
    reb: seasonReb,
    ast: seasonAst,
    threes: seasonThrees,
    pra: seasonPra,
    pa: seasonPa,
    pr: seasonPr,
    ra: seasonRa,
  };

  const last10 = windowStats(games);
  const last5 = windowStats(games.slice(0, MODEL_INPUT_L5_LIMIT));
  const std10 = windowStdDev(games);

  const provenance = inputWindowProvenance(games);
  return {
    last10,
    season,
    ext: { last5, std10 },
    meta: buildMetaFromGames(games),
    seasonKey,
    sampleGamesUsed: games.length,
    seasonGamesPlayed: gp,
    l10GameIds: provenance.l10GameIds,
    latestInputGameStartTime: provenance.latestInputGameStartTime,
  };
}

/** Game ids and newest start time for the logs already selected as model inputs. */
export function inputWindowProvenance(
  games: Array<{ game_id: string; start_time: string }>
): { l10GameIds: string[]; latestInputGameStartTime: string | null } {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const game of games) {
    const ms = Date.parse(game.start_time);
    if (!Number.isFinite(ms) || ms < latestMs) continue;
    latestMs = ms;
    latest = new Date(ms).toISOString();
  }
  return {
    l10GameIds: games.map((game) => game.game_id),
    latestInputGameStartTime: latest,
  };
}

/** Map prop_type (and common aliases) to stat key. Handles "points", "pts", "PRA", "pra", etc. */
const PROP_TO_STAT: Record<string, 'pts' | 'reb' | 'ast' | 'threes' | 'pra' | 'pa' | 'pr' | 'ra'> = {
  points: 'pts',
  pts: 'pts',
  rebounds: 'reb',
  reb: 'reb',
  assists: 'ast',
  ast: 'ast',
  threes: 'threes',
  points_assists: 'pa',
  points_rebounds: 'pr',
  rebounds_assists: 'ra',
  points_rebounds_assists: 'pra',
  pra: 'pra',
};

export type PropStatKey = keyof typeof PROP_TO_STAT;

/**
 * Infer stat from prop_type when no exact key match (e.g. "Player Points", "point").
 */
function inferStatFromPropType(key: string): 'pts' | 'reb' | 'ast' | 'threes' | 'pra' | 'pa' | 'pr' | 'ra' | null {
  if (!key) return null;
  if (key.includes('points_assists') || key.includes('assists_points')) return 'pa';
  if (key.includes('points_rebounds') || key.includes('rebounds_points')) return 'pr';
  if (key.includes('rebounds_assists') || key.includes('assists_rebounds')) return 'ra';
  if (key.includes('points_rebounds_assists') || key.includes('pra')) return 'pra';
  if (key.includes('rebound')) return 'reb';
  if (key.includes('assist')) return 'ast';
  if (key.includes('three') && !key.includes('assist')) return 'threes';
  if (key.includes('point')) return 'pts'; // "point", "points", "Player Points", etc.
  return null;
}

/**
 * Get last10 and season average for a given prop_type (e.g. "points", "pts", "Player Points", "threes").
 */
export function getStatsForPropType(
  inputs: PlayerPropModelInputs,
  propType: string
): {
  last10Avg: number;
  seasonAvg: number;
  last5Avg: number;
  observedStdDev: number;
  stat: PropStatSeriesKey;
  stability: StabilitySignals;
} | null {
  const key = (propType ?? '').toLowerCase().trim();
  const stat = PROP_TO_STAT[key] ?? inferStatFromPropType(key);
  if (!stat) return null;
  const stability = inputs.meta.signalsByStat[stat] ?? neutralStabilitySignals();
  return {
    last10Avg: inputs.last10[stat],
    seasonAvg: inputs.season[stat],
    last5Avg: inputs.ext.last5[stat],
    observedStdDev: inputs.ext.std10[stat],
    stat,
    stability,
  };
}
