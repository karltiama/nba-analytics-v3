/**
 * Current-season last-N windows over analytics player logs.
 * Missing counting stats stay missing. A zero-minute row with no points is a
 * did-not-play row and is not a game in the window.
 */

export type RecentLog = {
  gameId: string;
  startTime: string;
  points: number | null;
  rebounds: number | null;
  assists: number | null;
  minutes: number | string | null;
  fieldGoalsMade?: number | null;
  fieldGoalsAttempted?: number | null;
};

export type RecentWindow = {
  games: number;
  game_ids: string[];
  avg_points: number | null;
  avg_rebounds: number | null;
  avg_assists: number | null;
  fg_pct: number | null;
  avg_minutes: number | null;
};

export type RecentWindows = {
  games_played: number;
  last_5: RecentWindow;
  last_10: RecentWindow;
  last_20: RecentWindow;
};

const ZERO_MINUTES = new Set(['0', '00', '0:00', '00:00', '0.0']);

export function playedCountingPredicate(alias: string): string {
  return `(${alias}.points IS NOT NULL OR (${alias}.minutes IS NOT NULL AND ${alias}.minutes::text NOT IN ('0', '00', '0:00', '00:00', '0.0')))`;
}

export function isPlayedCountingLog(log: Pick<RecentLog, 'points' | 'minutes'>): boolean {
  if (log.points != null && Number.isFinite(log.points)) return true;
  if (log.minutes == null) return false;
  const minutes = String(log.minutes).trim();
  return minutes !== '' && !ZERO_MINUTES.has(minutes);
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
    avg_minutes: average(logs.map((log) => (log.minutes == null ? null : Number(log.minutes)))),
  };
}

/**
 * Newest final first. `asOf` drops a log that starts after that instant so a
 * historical evaluation cannot see a later game. Duplicate game ids collapse
 * to the first row after the time sort.
 */
export function recentWindows(logs: readonly RecentLog[], asOf?: string): RecentWindows {
  const seen = new Set<string>();
  const played = logs
    .filter((log) => isPlayedCountingLog(log))
    .filter((log) => asOf == null || log.startTime <= asOf)
    .slice()
    .sort((left, right) => right.startTime.localeCompare(left.startTime) || right.gameId.localeCompare(left.gameId))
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
