/**
 * Read-only loader for prop streaks. A player is left out whenever the facts behind a streak
 * claim are not all present: a stale box score would turn "missed last night" into "6 straight".
 */
import { filterAuthoritativeInjuries } from '@/lib/injuries/freshness';
import { parseMinutesText } from '@/lib/players/minutes-sql';
import { isPlayedCountingLog } from '@/lib/players/recent-windows';
import {
  MAX_DAYS_SINCE_LAST_GAME,
  MIN_BOOKS,
  SHORTEST_PRICE,
  daysBetween,
  measureStreak,
  rankStreaks,
  type MarketLine,
  type PropStreak,
  type StreakLog,
} from './streaks';

export type Sql = (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

export type StreakLines = { observedAt: string; lines: MarketLine[] };
export type LoadStreakLines = (gameId: string) => Promise<StreakLines | null>;

export const STREAK_GAMES_SQL = `
SELECT g.game_id::text AS game_id, g.season::text AS season, g.start_time,
       g.home_team_id::text AS home_team_id, g.away_team_id::text AS away_team_id,
       h.abbreviation AS home_abbr, a.abbreviation AS away_abbr
FROM analytics.games g
LEFT JOIN analytics.teams h ON h.team_id = g.home_team_id
LEFT JOIN analytics.teams a ON a.team_id = g.away_team_id
WHERE g.start_time >= ($1::date::timestamp AT TIME ZONE 'America/New_York')
  AND g.start_time < (($1::date + 1)::timestamp AT TIME ZONE 'America/New_York')
ORDER BY g.start_time, g.game_id
`.trim();

/** Every finished non-preseason game this season for the listed players, before the slate date. */
export const STREAK_LOGS_SQL = `
SELECT l.player_id::text AS player_id, p.full_name, l.team_id::text AS team_id, l.game_id::text AS game_id,
       to_char((g.start_time AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') AS et_date,
       (g.home_team_id = l.team_id) AS home,
       CASE WHEN g.home_team_id = l.team_id THEN a.abbreviation ELSE h.abbreviation END AS opponent,
       l.minutes, l.points, l.rebounds, l.assists, l.three_pointers_made,
       l.field_goals_attempted, l.free_throws_attempted
FROM analytics.player_game_logs l
JOIN analytics.games g ON g.game_id = l.game_id
LEFT JOIN analytics.players p ON p.player_id = l.player_id
LEFT JOIN analytics.teams h ON h.team_id = g.home_team_id
LEFT JOIN analytics.teams a ON a.team_id = g.away_team_id
WHERE l.player_id::text = ANY($1::text[])
  AND g.season::text = $2
  AND g.status = 'Final'
  AND g.season_phase <> 'PRESEASON'
  AND (g.start_time AT TIME ZONE 'America/New_York')::date < $3::date
ORDER BY g.start_time DESC, l.game_id DESC
`.trim();

/** Each team's newest finished game, and whether its box score has arrived. */
export const LATEST_BOX_SQL = `
SELECT t.team_id,
       EXISTS (
         SELECT 1 FROM analytics.player_game_logs l
         WHERE l.game_id = latest.game_id AND l.team_id::text = t.team_id
       ) AS has_box
FROM unnest($1::text[]) AS t(team_id)
CROSS JOIN LATERAL (
  SELECT g.game_id
  FROM analytics.games g
  WHERE (g.home_team_id::text = t.team_id OR g.away_team_id::text = t.team_id)
    AND g.season::text = $2
    AND g.status = 'Final'
    AND g.season_phase <> 'PRESEASON'
    AND (g.start_time AT TIME ZONE 'America/New_York')::date < $3::date
  ORDER BY g.start_time DESC
  LIMIT 1
) latest
`.trim();

export const STREAK_INJURIES_SQL = `
SELECT player_id::text AS player_id, status, snapshot_at
FROM analytics.player_injury_status_current
WHERE team_id::text = ANY($1::text[])
`.trim();

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const isTrue = (value: unknown) => value === true || value === 't';

function toLog(row: Record<string, unknown>): StreakLog | null {
  const minutes = row.minutes == null ? null : String(row.minutes);
  const stats = {
    points: num(row.points),
    rebounds: num(row.rebounds),
    assists: num(row.assists),
    threes: num(row.three_pointers_made),
  };
  const played = isPlayedCountingLog({
    ...stats,
    minutes,
    threePointersMade: stats.threes,
    fieldGoalsAttempted: num(row.field_goals_attempted),
    freeThrowsAttempted: num(row.free_throws_attempted),
  });
  if (!played) return null;
  return {
    ...stats,
    gameId: text(row.game_id),
    date: text(row.et_date),
    teamId: text(row.team_id),
    opponent: text(row.opponent),
    home: isTrue(row.home),
    minutes: parseMinutesText(minutes),
  };
}

export type PropStreaksResult = {
  streaks: PropStreak[];
  games: { scheduled: number; with_lines: number };
  /** Oldest capture time among the boards used. */
  lines_at: string | null;
};

export async function loadPropStreaks(input: {
  date: string;
  now: Date;
  query: Sql;
  /** Season logs change once a day, so the caller may keep them. Defaults to `query`. */
  logsQuery?: Sql;
  loadLines: LoadStreakLines;
  env: Record<string, string | undefined>;
}): Promise<PropStreaksResult> {
  const { date, now, query } = input;
  const games = await query(STREAK_GAMES_SQL, [date]);
  const boards = (
    await Promise.all(
      games.map(async (game) => {
        // One unreadable board leaves its game out. It does not take down the slate.
        const board = await input.loadLines(text(game.game_id)).catch((error) => {
          console.error('prop streaks board:', error);
          return null;
        });
        const lines = (board?.lines ?? []).filter((line) => line.books >= MIN_BOOKS && line.best.odds >= SHORTEST_PRICE);
        return board && lines.length > 0 ? [{ game, observedAt: board.observedAt, lines }] : [];
      })
    )
  ).flat();
  const counts = { scheduled: games.length, with_lines: boards.length };
  if (boards.length === 0) return { streaks: [], games: counts, lines_at: null };

  const season = text(boards[0].game.season);
  const teamIds = [...new Set(boards.flatMap(({ game }) => [text(game.home_team_id), text(game.away_team_id)]))].sort();
  // One read per game: a kept read stays small all season, and one game tipping off does not
  // change what the other games asked for.
  const logReads = boards.map(({ lines }) =>
    (input.logsQuery ?? query)(STREAK_LOGS_SQL, [[...new Set(lines.map((line) => line.playerId))].sort(), season, date])
  );
  const [logRows, boxRows, injuryRows] = await Promise.all([
    Promise.all(logReads).then((reads) => reads.flat()),
    query(LATEST_BOX_SQL, [teamIds, season, date]),
    query(STREAK_INJURIES_SQL, [teamIds]),
  ]);

  const names = new Map<string, string>();
  const logs = new Map<string, StreakLog[]>();
  for (const row of logRows) {
    const playerId = text(row.player_id);
    const log = toLog(row);
    if (!log) continue;
    names.set(playerId, text(row.full_name));
    const list = logs.get(playerId) ?? [];
    if (!list.some((known) => known.gameId === log.gameId)) list.push(log);
    logs.set(playerId, list);
  }
  const boxReady = new Set(boxRows.filter((row) => isTrue(row.has_box)).map((row) => text(row.team_id)));
  const injuries = new Map(
    filterAuthoritativeInjuries(
      injuryRows.map((row) => ({
        playerId: text(row.player_id),
        status: row.status == null ? null : String(row.status),
        snapshotAt: row.snapshot_at as string | Date | null,
      })),
      input.env,
      now
    ).map((row) => [row.playerId, text(row.status).toLowerCase()])
  );

  const streaks = boards.flatMap(({ game, observedAt, lines }) =>
    lines.flatMap((line): PropStreak[] => {
      const own = logs.get(line.playerId) ?? [];
      const latest = own[0];
      const name = names.get(line.playerId);
      if (!latest || !name || daysBetween(latest.date, date) > MAX_DAYS_SINCE_LAST_GAME) return [];
      const home = latest.teamId === text(game.home_team_id);
      // A player traded since their last game has a new role, and the run was built in the old one.
      if (!home && latest.teamId !== text(game.away_team_id)) return [];
      if (!boxReady.has(latest.teamId)) return [];
      const injury = injuries.get(line.playerId) ?? '';
      if (injury.startsWith('out') || injury.startsWith('doubtful')) return [];
      const run = measureStreak(own, line.market, line.line);
      if (!run) return [];
      return [
        {
          ...run,
          player_id: line.playerId,
          player: name,
          team: text(home ? game.home_abbr : game.away_abbr),
          opponent: text(home ? game.away_abbr : game.home_abbr),
          home,
          game_id: text(game.game_id),
          start_time: new Date(game.start_time as string | Date).toISOString(),
          market: line.market,
          line: line.line,
          books: line.books,
          best_price: line.best,
          questionable: injury.startsWith('questionable'),
          lines_at: observedAt,
        },
      ];
    })
  );
  return {
    streaks: rankStreaks(streaks),
    games: counts,
    lines_at: boards.map((board) => board.observedAt).sort()[0],
  };
}
