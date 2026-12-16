/**
 * Read-only facts for the pregame card's story. Each read fails on its own: a missing fact drops out
 * of the story and the card still renders.
 */

import { partialTeamProfile } from '@/lib/pregame-matchup/aggregate';
import { currentSeasonTeamQuery } from '@/lib/pregame-matchup/queries';
import { teamRow } from '@/lib/pregame-matchup/rows';
import { currentSeasonWindow } from '@/lib/pregame-matchup/window';
import { parseMinutes } from '@/lib/scoreboard/box-verify';
import type { StoredScoreboardGame } from '@/lib/scoreboard/contract';
import { classifyInjuryStatus, selectKeyInjuries, type PlayerInjuryInput } from './injuries';
import type { CardContextEntry, Sql } from './load';
import {
  AFFECTED_MAX_ROWS,
  AFFECTED_MIN_GAMES,
  AFFECTED_MIN_STAR_MINUTES,
  MAX_ABSENCES_PER_TEAM,
  affectedTeammates,
  buildStory,
  nicknameOf,
  sortAbsences,
  type AbsenceStatus,
  type Affected,
  type LinePoint,
  type StoryAbsence,
  type StoryKind,
  type StorySide,
  type TeamForm,
  type TeamLog,
  type TeamRanks,
} from './story';

/** Main points line per player for one game, from the stored props board. No prices. */
export type PropLines = { observedAt: string; points: Map<string, number> };
export type LoadPropLines = (gameId: string) => Promise<PropLines | null>;

export type StoryTeamAbsences = {
  players: Array<{ name: string; status: AbsenceStatus; ppg: number | null; games: number }>;
  extra: number;
};

export type CardStoryEntry = {
  kind: StoryKind;
  headline: string;
  detail: string;
  form: { away: TeamForm | null; home: TeamForm | null };
  line: { path: Array<{ at: string; home_spread: number }>; open_total: number | null } | null;
  ranks: { away: { offense: number; defense: number }; home: { offense: number; defense: number } } | null;
  /** Null when the injury report is unavailable. */
  absences: { away: StoryTeamAbsences; home: StoryTeamAbsences } | null;
  affected: {
    player: string;
    /** When the stored prop lines were captured. Null when the board could not be read. */
    lines_at: string | null;
    /** True when those lines were captured before the player was listed Out. */
    before_news: boolean;
    rows: Array<{
      name: string;
      minutes: [number, number];
      points: [number, number];
      games: [number, number];
      line: number | null;
    }>;
  } | null;
};

export const LAST_FIVE_SQL = `
SELECT team_id, won
FROM (
  SELECT t.team_id,
         (CASE WHEN g.home_team_id = t.team_id THEN g.home_score > g.away_score ELSE g.away_score > g.home_score END) AS won,
         row_number() OVER (PARTITION BY t.team_id ORDER BY g.start_time DESC) AS rn
  FROM unnest($1::text[]) AS t(team_id)
  JOIN analytics.games g ON g.home_team_id = t.team_id OR g.away_team_id = t.team_id
  WHERE g.season = $2
    AND g.status = 'Final'
    AND g.season_phase IN ('REGULAR', 'IST')
    AND g.home_score IS NOT NULL AND g.away_score IS NOT NULL
    AND (g.start_time AT TIME ZONE 'America/New_York')::date < $3::date
) recent
WHERE rn <= 5
`.trim();

/** DraftKings spread and total recorded on the game's own ET date. */
export const LINE_PATH_SQL = `
SELECT game_id, snapshot_at, home_spread, total
FROM analytics.game_odds_history
WHERE lower(vendor) = 'draftkings'
  AND game_id = ANY($1::text[])
  AND snapshot_at >= ($2::date::timestamp AT TIME ZONE 'America/New_York')
  AND snapshot_at <= $3::timestamptz
ORDER BY snapshot_at, id
`.trim();

export const STATUS_HISTORY_SQL = `
SELECT player_id, status, snapshot_at
FROM (
  SELECT h.player_id, h.status, h.snapshot_at, h.id,
         lag(h.status) OVER (PARTITION BY h.player_id ORDER BY h.snapshot_at, h.id) AS prev
  FROM analytics.player_injury_status_history h
  WHERE h.player_id = ANY($1::text[])
) changes
WHERE prev IS DISTINCT FROM status
ORDER BY player_id, snapshot_at, id
`.trim();

export const TEAM_LOGS_SQL = `
SELECT l.team_id, l.game_id, l.player_id, p.last_name, p.full_name, l.minutes, l.points
FROM analytics.player_game_logs l
JOIN analytics.games g ON g.game_id = l.game_id
LEFT JOIN analytics.players p ON p.player_id = l.player_id
WHERE l.team_id = ANY($1::text[])
  AND ($4::text[] IS NULL OR l.player_id = ANY($4::text[]))
  AND g.season = $2
  AND g.status = 'Final'
  AND g.season_phase IN ('REGULAR', 'IST')
  AND (g.start_time AT TIME ZONE 'America/New_York')::date < $3::date
ORDER BY g.start_time, l.game_id
`.trim();

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function iso(value: unknown): string | null {
  const at = value instanceof Date ? value : new Date(text(value));
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

async function rows(query: Sql, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  try {
    return await query(sql, params);
  } catch {
    return [];
  }
}

function group<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const list = out.get(key(item));
    if (list) list.push(item);
    else out.set(key(item), [item]);
  }
  return out;
}

const LABEL: Record<string, AbsenceStatus> = { out: 'Out', doubtful: 'Doubtful', questionable: 'Q' };

function statusLabel(status: unknown): AbsenceStatus | null {
  return LABEL[classifyInjuryStatus(text(status)) ?? ''] ?? null;
}

type StatusRun = { status: AbsenceStatus | null; since: string };

/** Runs of one status, so "Out" and "Out - knee" read as the same listing. Oldest first. */
function statusRuns(history: Record<string, unknown>[]): StatusRun[] {
  const runs: StatusRun[] = [];
  for (const row of history) {
    const since = iso(row.snapshot_at);
    if (!since) continue;
    const status = statusLabel(row.status);
    if (runs.length > 0 && runs[runs.length - 1].status === status) continue;
    runs.push({ status, since });
  }
  return runs;
}

/** Rank 1 is the best. Only a full 30-team league is ranked. */
export function leagueRanks(teamRows: Record<string, unknown>[]): Map<string, TeamRanks> {
  const profiles = teamRows.flatMap((row) => {
    const sums = teamRow(row);
    const profile = sums ? partialTeamProfile(sums) : null;
    return profile ? [profile] : [];
  });
  const out = new Map<string, TeamRanks>();
  if (profiles.length !== 30) return out;
  for (const p of profiles) {
    out.set(p.teamId, {
      offense: 1 + profiles.filter((q) => q.offensiveRating > p.offensiveRating).length,
      defense: 1 + profiles.filter((q) => q.defensiveRating < p.defensiveRating).length,
      offensiveRating: p.offensiveRating,
      defensiveRating: p.defensiveRating,
    });
  }
  return out;
}

/** Players without a game this season take a slot only when nobody else is listed. The rest are counted. */
function listAbsences(absences: StoryAbsence[]): StoryTeamAbsences {
  const played = absences.filter((player) => player.games > 0);
  const shown = (played.length > 0 ? played : absences).slice(0, MAX_ABSENCES_PER_TEAM);
  return {
    players: shown.map(({ name, status, ppg, games }) => ({ name, status, ppg, games })),
    extra: absences.length - shown.length,
  };
}

async function affectedEntry(
  affected: Affected,
  gameId: string,
  loadPropLines: LoadPropLines | undefined
): Promise<NonNullable<CardStoryEntry['affected']>> {
  let board: PropLines | null = null;
  try {
    board = loadPropLines ? await loadPropLines(gameId) : null;
  } catch {
    board = null;
  }
  const line = (playerId: string) => board?.points.get(playerId) ?? null;
  // A teammate with a line comes first. Within each group the biggest change in minutes leads.
  const ordered = [
    ...affected.rows.filter((row) => line(row.playerId) != null),
    ...affected.rows.filter((row) => line(row.playerId) == null),
  ].slice(0, AFFECTED_MAX_ROWS);
  return {
    player: affected.player,
    lines_at: board?.observedAt ?? null,
    before_news: Boolean(board && affected.since && Date.parse(board.observedAt) < Date.parse(affected.since)),
    rows: ordered.map((row) => ({
      name: row.name,
      minutes: row.minutes,
      points: row.points,
      games: row.games,
      line: line(row.playerId),
    })),
  };
}

export async function loadCardStories(input: {
  games: StoredScoreboardGame[];
  entries: Record<string, CardContextEntry>;
  /** Scoreboard game id → analytics game id, for uniquely matched games only. */
  analyticsIds: ReadonlyMap<string, string>;
  players: PlayerInjuryInput[] | null;
  query: Sql;
  now: Date;
  env: Record<string, string | undefined>;
  loadPropLines?: LoadPropLines;
}): Promise<Record<string, CardStoryEntry>> {
  const games = input.games.filter(
    (game) => game.lifecycle === 'scheduled' && input.analyticsIds.has(game.gameId) && input.entries[game.gameId]
  );
  if (games.length === 0) return {};
  const date = games[0].etDate;
  const season = String(games[0].season);
  const teamIds = [...new Set(games.flatMap((game) => [game.homeTeamId, game.visitorTeamId]))];
  const window = currentSeasonWindow(season, date);
  const teamQuery = window ? currentSeasonTeamQuery(window) : null;

  const formRows = await rows(input.query, LAST_FIVE_SQL, [teamIds, season, date]);
  const lineRows = await rows(input.query, LINE_PATH_SQL, [[...input.analyticsIds.values()], date, input.now.toISOString()]);
  const ranks = leagueRanks(teamQuery ? await rows(input.query, teamQuery.text, teamQuery.params) : []);

  // The same gate as the card's injury list: fresh report, 10+ usual minutes, same-day Questionable.
  const keyByTeam = new Map(
    teamIds.map((teamId) => [
      teamId,
      selectKeyInjuries({ players: input.players ?? [], teamId, gameEtDate: date, now: input.now, env: input.env }),
    ])
  );
  const keyIds = [...keyByTeam.values()].flat().map((player) => player.playerId);
  const history = group(
    keyIds.length > 0 ? await rows(input.query, STATUS_HISTORY_SQL, [keyIds]) : [],
    (row) => text(row.player_id)
  );
  const injuredTeams = teamIds.filter((teamId) => (keyByTeam.get(teamId) ?? []).length > 0);
  // Injured players' own games first. Whole-team logs only where one of them could fill a teammate table.
  const ownLogs = group(
    keyIds.length > 0 ? await rows(input.query, TEAM_LOGS_SQL, [injuredTeams, season, date, keyIds]) : [],
    (row) => text(row.team_id)
  );

  const formOf = (teamId: string): TeamForm | null => {
    const played = formRows.filter((row) => text(row.team_id) === teamId);
    if (played.length === 0) return null;
    const wins = played.filter((row) => row.won === true || row.won === 't').length;
    return { wins, losses: played.length - wins };
  };
  const logsOf = (source: Map<string, Record<string, unknown>[]>, teamId: string): TeamLog[] =>
    (source.get(teamId) ?? []).map((row) => ({
      gameId: text(row.game_id),
      playerId: text(row.player_id),
      name: text(row.last_name) || text(row.full_name) || 'Unknown',
      minutes: num(parseMinutes(row.minutes == null ? null : String(row.minutes))) ?? 0,
      points: num(row.points) ?? 0,
    }));

  const tableTeams = injuredTeams.filter((teamId) => {
    const own = logsOf(ownLogs, teamId).filter((log) => log.minutes > 0);
    return (keyByTeam.get(teamId) ?? []).some((player) => {
      const games = own.filter((log) => log.playerId === player.playerId);
      const minutes = games.reduce((sum, log) => sum + log.minutes, 0);
      return player.status === 'out' && games.length >= AFFECTED_MIN_GAMES && minutes / games.length >= AFFECTED_MIN_STAR_MINUTES;
    });
  });
  const teamLogRows = group(
    tableTeams.length > 0 ? await rows(input.query, TEAM_LOGS_SQL, [tableTeams, season, date, null]) : [],
    (row) => text(row.team_id)
  );

  const out: Record<string, CardStoryEntry> = {};
  await Promise.all(
    games.map(async (game) => {
      const entry = input.entries[game.gameId];
      const reportReady = entry.injuries.status !== 'unavailable';
      const side = (teamId: string, abbr: string | null, name: string | null, which: 'away' | 'home') => {
        const ownTeamLogs = logsOf(ownLogs, teamId);
        const absences: StoryAbsence[] = sortAbsences((reportReady ? keyByTeam.get(teamId) ?? [] : []).map((player) => {
          const own = ownTeamLogs.filter((log) => log.playerId === player.playerId && log.minutes > 0);
          const runs = statusRuns(history.get(player.playerId) ?? []);
          const status = LABEL[player.status];
          const current = runs.length > 0 && runs[runs.length - 1].status === status ? runs[runs.length - 1] : null;
          const before = current && runs.length > 1 ? runs[runs.length - 2] : null;
          return {
            playerId: player.playerId,
            name: player.lastName,
            status,
            ppg: own.length > 0 ? own.reduce((sum, log) => sum + log.points, 0) / own.length : null,
            mpg: own.length > 0 ? own.reduce((sum, log) => sum + log.minutes, 0) / own.length : null,
            games: own.length,
            since: current?.since ?? null,
            previous: before?.status ?? null,
            previousSince: before?.since ?? null,
          };
        }));
        const label = text(abbr) || (which === 'away' ? 'Away' : 'Home');
        const rest = entry.schedule.teams?.[which];
        const storySide: StorySide = {
          abbr: label,
          nickname: nicknameOf(name, label),
          absences,
          form: formOf(teamId),
          ranks: ranks.get(teamId) ?? null,
          backToBack: rest?.kind === 'rest' && rest.back_to_back,
        };
        return { storySide, teamLogs: logsOf(teamLogRows, teamId) };
      };
      const away = side(game.visitorTeamId, game.visitorAbbr, game.visitorName, 'away');
      const home = side(game.homeTeamId, game.homeAbbr, game.homeName, 'home');
      const analyticsId = input.analyticsIds.get(game.gameId) as string;
      const line: LinePoint[] = lineRows.flatMap((row) => {
        const at = iso(row.snapshot_at);
        return text(row.game_id) === analyticsId && at ? [{ at, homeSpread: num(row.home_spread), total: num(row.total) }] : [];
      });

      const { playerId: aboutId, ...story } = buildStory({ away: away.storySide, home: home.storySide, line, now: input.now });
      // The teammate table backs up an absence headline. Any other story keeps the league ranks.
      const about = [away, home].find(({ storySide }) => storySide.absences.some((p) => p.playerId === aboutId));
      const absent = about?.storySide.absences.find((p) => p.playerId === aboutId);
      const affected =
        about && absent
          ? affectedTeammates({
              absent,
              gameIds: [...new Set(about.teamLogs.map((log) => log.gameId))],
              logs: about.teamLogs,
              unavailable: new Set(about.storySide.absences.filter((p) => p.status !== 'Q').map((p) => p.playerId)),
            })
          : null;
      const spreads = line.flatMap((point) => (point.homeSpread == null ? [] : [{ at: point.at, home_spread: point.homeSpread }]));
      out[game.gameId] = {
        ...story,
        form: { away: away.storySide.form, home: home.storySide.form },
        line: line.length > 0 ? { path: spreads, open_total: line.find((point) => point.total != null)?.total ?? null } : null,
        ranks:
          away.storySide.ranks && home.storySide.ranks
            ? {
                away: { offense: away.storySide.ranks.offense, defense: away.storySide.ranks.defense },
                home: { offense: home.storySide.ranks.offense, defense: home.storySide.ranks.defense },
              }
            : null,
        absences: reportReady
          ? { away: listAbsences(away.storySide.absences), home: listAbsences(home.storySide.absences) }
          : null,
        affected: affected ? await affectedEntry(affected, analyticsId, input.loadPropLines) : null,
      };
    })
  );
  return out;
}
