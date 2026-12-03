/**
 * Current-season last-N windows over analytics player logs.
 *
 * Participation follows the shared minutes/DNP contract in
 * `lib/wowy/appearance.ts` (same rules as minutes-projection / ledger):
 * - minutes "00" is a DNP/inactive roster row and is never a window game
 * - minutes "0"/"0.0" without box activity is DNP (2026-27 BallDontLie)
 * - played games with zero points/rebounds/assists stay in when minutes > 0
 * - malformed / unparseable minutes are excluded
 *
 * Do not classify participation from points alone.
 */

import { minutesDecimalSql } from '@/lib/players/minutes-sql';
import { classifyWowyAppearance } from '@/lib/wowy/appearance';

export type RecentLog = {
  gameId: string;
  startTime: string;
  points: number | null;
  rebounds: number | null;
  assists: number | null;
  minutes: number | string | null;
  fieldGoalsMade?: number | null;
  fieldGoalsAttempted?: number | null;
  threePointersMade?: number | null;
  freeThrowsAttempted?: number | null;
};

export type RecentWindow = {
  games: number;
  game_ids: string[];
  avg_points: number | null;
  avg_rebounds: number | null;
  avg_assists: number | null;
  /** 0–100 percentage when attempts are known; null when unavailable. */
  fg_pct: number | null;
  avg_minutes: number | null;
};

export type RecentWindows = {
  games_played: number;
  last_5: RecentWindow;
  last_10: RecentWindow;
  last_20: RecentWindow;
};

/**
 * SQL twin of `isPlayedCountingLog` for analytics.player_game_logs filters.
 * Keeps DNP roster rows out of LIMIT windows so newest N are true appearances.
 */
export function playedCountingPredicate(alias: string): string {
  const mins = minutesDecimalSql(`${alias}.minutes`);
  const token = `btrim(COALESCE(${alias}.minutes::text, ''))`;
  const box = `(COALESCE(${alias}.points, 0) + COALESCE(${alias}.rebounds, 0) + COALESCE(${alias}.assists, 0)
    + COALESCE(${alias}.three_pointers_made, 0) + COALESCE(${alias}.field_goals_attempted, 0)
    + COALESCE(${alias}.free_throws_attempted, 0))`;
  return `((${mins}) > 0 OR ((${mins}) = 0 AND ${token} IS DISTINCT FROM '00' AND (${box}) > 0))`;
}

export function isPlayedCountingLog(
  log: Pick<
    RecentLog,
    | 'points'
    | 'rebounds'
    | 'assists'
    | 'minutes'
    | 'fieldGoalsAttempted'
    | 'threePointersMade'
    | 'freeThrowsAttempted'
  >
): boolean {
  return (
    classifyWowyAppearance({
      minutes: log.minutes,
      points: log.points,
      rebounds: log.rebounds,
      assists: log.assists,
      three_pointers_made: log.threePointersMade ?? null,
      field_goals_attempted: log.fieldGoalsAttempted ?? null,
      free_throws_attempted: log.freeThrowsAttempted ?? null,
    }).class === 'played'
  );
}

function average(values: Array<number | null | undefined>): number | null {
  const present = values.filter((value): value is number => value != null && Number.isFinite(value));
  if (present.length === 0) return null;
  return present.reduce((sum, value) => sum + value, 0) / present.length;
}

function summarize(logs: RecentLog[]): RecentWindow {
  let made = 0;
  let attempted = 0;
  let attemptsKnown = false;
  for (const log of logs) {
    if (log.fieldGoalsMade == null || log.fieldGoalsAttempted == null) continue;
    attemptsKnown = true;
    made += log.fieldGoalsMade;
    attempted += log.fieldGoalsAttempted;
  }
  return {
    games: logs.length,
    game_ids: logs.map((log) => log.gameId),
    avg_points: average(logs.map((log) => log.points)),
    avg_rebounds: average(logs.map((log) => log.rebounds)),
    avg_assists: average(logs.map((log) => log.assists)),
    fg_pct: attemptsKnown && attempted > 0 ? (made / attempted) * 100 : null,
    avg_minutes: average(
      logs.map((log) => {
        const appearance = classifyWowyAppearance({ minutes: log.minutes });
        return appearance.minutes;
      })
    ),
  };
}

/**
 * Newest final first. `asOf` drops a log that starts after that instant so a
 * historical evaluation cannot see a later game. Duplicate game ids collapse
 * to the first row after the time sort. Sample sizes are honest when fewer
 * than N eligible games exist.
 */
export function recentWindows(logs: readonly RecentLog[], asOf?: string): RecentWindows {
  const seen = new Set<string>();
  const played = logs
    .filter((log) => isPlayedCountingLog(log))
    .filter((log) => asOf == null || log.startTime <= asOf)
    .slice()
    .sort(
      (left, right) =>
        right.startTime.localeCompare(left.startTime) || right.gameId.localeCompare(left.gameId)
    )
    .filter((log) => {
      if (seen.has(log.gameId)) return false;
      seen.add(log.gameId);
      return true;
    });
  return {
    games_played: played.length,
    last_5: summarize(played.slice(0, 5)),
    last_10: summarize(played.slice(0, 10)),
    last_20: summarize(played.slice(0, 20)),
  };
}
