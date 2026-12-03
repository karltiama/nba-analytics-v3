/**
 * Serving-only overlay. Confirmed analytics finals replace a stale display
 * lifecycle for the response. This does not write display rows, request ids,
 * or odds.
 */

import {
  SCOREBOARD_PROVIDER,
  type ScoreboardGame,
  type ScoreboardPlayerLine,
  type StoredTeamRecord,
} from './contract';

export type ConfirmedFinalServing = {
  gameId: string;
  season: number;
  etDate: string;
  seasonPhase: string;
  scheduledTip: string | null;
  homeTeamId: string;
  awayTeamId: string;
  homeAbbr: string | null;
  awayAbbr: string | null;
  homeName: string | null;
  awayName: string | null;
  homeScore: number;
  awayScore: number;
};

export const CONFIRMED_FINALS_FOR_DATE_SQL = `
select g.game_id::text as game_id,
       g.season::int as season,
       to_char(g.start_time at time zone 'America/New_York', 'YYYY-MM-DD') as et_date,
       g.season_phase,
       g.start_time,
       g.home_team_id::text as home_team_id,
       g.away_team_id::text as away_team_id,
       ht.abbreviation as home_abbr,
       vt.abbreviation as away_abbr,
       ht.full_name as home_name,
       vt.full_name as away_name,
       g.home_score::int as home_score,
       g.away_score::int as away_score
  from analytics.games g
  left join analytics.teams ht on ht.team_id::text = g.home_team_id::text
  left join analytics.teams vt on vt.team_id::text = g.away_team_id::text
 where g.status = 'Final'
   and (g.start_time at time zone 'America/New_York')::date = $1::date
`;

type Queryable = {
  query: (sql: string, values: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

function text(value: unknown): string | null {
  if (value == null) return null;
  const out = String(value).trim();
  return out === '' ? null : out;
}

function integer(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function confirmedFinalFromRow(row: Record<string, unknown>): ConfirmedFinalServing | null {
  const gameId = text(row.game_id);
  const season = integer(row.season);
  const etDate = text(row.et_date);
  const homeTeamId = text(row.home_team_id);
  const awayTeamId = text(row.away_team_id);
  const homeScore = integer(row.home_score);
  const awayScore = integer(row.away_score);
  if (!gameId || season == null || !etDate || !homeTeamId || !awayTeamId || homeScore == null || awayScore == null) {
    return null;
  }
  const tip = row.start_time instanceof Date ? row.start_time.toISOString() : text(row.start_time);
  return {
    gameId,
    season,
    etDate,
    seasonPhase: text(row.season_phase) ?? '',
    scheduledTip: tip,
    homeTeamId,
    awayTeamId,
    homeAbbr: text(row.home_abbr),
    awayAbbr: text(row.away_abbr),
    homeName: text(row.home_name),
    awayName: text(row.away_name),
    homeScore,
    awayScore,
  };
}

export async function loadConfirmedFinalsForDate(db: Queryable, date: string): Promise<ConfirmedFinalServing[]> {
  const result = await db.query(CONFIRMED_FINALS_FOR_DATE_SQL, [date]);
  const finals: ConfirmedFinalServing[] = [];
  for (const row of result.rows) {
    const parsed = confirmedFinalFromRow(row);
    if (parsed) finals.push(parsed);
  }
  return finals;
}

function sameIdentity(game: ScoreboardGame, final: ConfirmedFinalServing): boolean {
  return (
    game.et_date === final.etDate &&
    game.home.provider_team_id === final.homeTeamId &&
    game.visitor.provider_team_id === final.awayTeamId
  );
}

function alreadyConfirmed(game: ScoreboardGame, final: ConfirmedFinalServing): boolean {
  return game.lifecycle === 'final' && game.home.score === final.homeScore && game.visitor.score === final.awayScore;
}

function withoutMarket(game: ScoreboardGame): ScoreboardGame {
  const { market: _market, ...rest } = game;
  return rest;
}

function overlayExisting(game: ScoreboardGame, final: ConfirmedFinalServing): ScoreboardGame {
  return {
    ...withoutMarket(game),
    lifecycle: 'final',
    stale: false,
    stale_reason: null,
    polling_state: 'complete',
    home: { ...game.home, score: final.homeScore },
    visitor: { ...game.visitor, score: final.awayScore },
    result_source: 'analytics_final',
  };
}

function derivedGame(final: ConfirmedFinalServing): ScoreboardGame {
  const seasonType = final.seasonPhase === 'preseason' ? 'preseason' : 'regular';
  return {
    game_id: final.gameId,
    provider: SCOREBOARD_PROVIDER,
    season: final.season,
    season_type: seasonType,
    season_type_source: 'request_season_type',
    model_eligible: false,
    et_date: final.etDate,
    scheduled_tip: final.scheduledTip,
    lifecycle: 'final',
    provider_status: null,
    period: null,
    clock: null,
    overtime_periods: 0,
    home: {
      provider_team_id: final.homeTeamId,
      abbreviation: final.homeAbbr,
      name: final.homeName,
      score: final.homeScore,
    },
    visitor: {
      provider_team_id: final.awayTeamId,
      abbreviation: final.awayAbbr,
      name: final.awayName,
      score: final.awayScore,
    },
    acquired_at: null,
    last_changed_at: null,
    stale: false,
    stale_reason: null,
    polling_state: 'complete',
    box_score: { completeness: 'none', acquired_at: null, players: [] },
    result_source: 'analytics_final',
  };
}

/**
 * One date's display games plus one date's confirmed finals.
 * An existing final with the same score stays a scoreboard observation.
 * A stale or missing display does not outrank a confirmed final.
 * Games with no confirmed final are unchanged.
 */
export function overlayConfirmedFinals(
  games: readonly ScoreboardGame[],
  finals: readonly ConfirmedFinalServing[]
): ScoreboardGame[] {
  const byId = new Map(finals.map((row) => [row.gameId, row]));
  const seen = new Set<string>();
  const overlaid = games.map((game) => {
    const final = byId.get(game.game_id);
    if (!final) return game;
    seen.add(game.game_id);
    if (!sameIdentity(game, final)) return game;
    if (alreadyConfirmed(game, final)) return game;
    return overlayExisting(game, final);
  });
  const added = finals
    .filter((final) => !seen.has(final.gameId) && !games.some((game) => game.game_id === final.gameId))
    .map(derivedGame)
    .sort((left, right) => {
      const tip = (left.scheduled_tip ?? '').localeCompare(right.scheduled_tip ?? '');
      return tip !== 0 ? tip : left.game_id.localeCompare(right.game_id);
    });
  return [...overlaid, ...added];
}

export type AnalyticsRecordFinal = {
  season: number;
  phase: string;
  etDate: string;
  homeTeamId: string;
  awayTeamId: string;
  homeScore: number;
  awayScore: number;
};

/** Regular-season and IST finals strictly before the slate date. One pass, no per-team query. */
export function recordsBeforeDate(
  finals: readonly AnalyticsRecordFinal[],
  season: number,
  beforeDate: string
): StoredTeamRecord[] {
  const records = new Map<string, StoredTeamRecord>();
  const add = (teamId: string, won: boolean) => {
    const current = records.get(teamId) ?? { season, teamId, wins: 0, losses: 0 };
    if (won) current.wins += 1;
    else current.losses += 1;
    records.set(teamId, current);
  };
  for (const game of finals) {
    const phase = game.phase.toUpperCase();
    if (game.season !== season || (phase !== 'REGULAR' && phase !== 'IST')) continue;
    if (game.etDate >= beforeDate || game.homeScore === game.awayScore) continue;
    add(game.homeTeamId, game.homeScore > game.awayScore);
    add(game.awayTeamId, game.awayScore > game.homeScore);
  }
  return [...records.values()];
}

export const ANALYTICS_RECORDS_BEFORE_DATE_SQL = `
with finals as (
  select g.season::int as season,
         g.home_team_id::text as home_team_id,
         g.away_team_id::text as away_team_id,
         g.home_score::int as home_score,
         g.away_score::int as away_score
    from analytics.games g
   where g.status = 'Final'
     and upper(coalesce(g.season_phase, 'REGULAR')) in ('REGULAR', 'IST')
     and (g.start_time at time zone 'America/New_York')::date < $1::date
     and g.home_score is not null
     and g.away_score is not null
     and g.home_score <> g.away_score
), sides as (
  select season, home_team_id as team_id, home_score > away_score as won from finals
  union all
  select season, away_team_id, away_score > home_score from finals
)
select season, team_id,
       count(*) filter (where won)::int as wins,
       count(*) filter (where not won)::int as losses
  from sides
 group by season, team_id
`;

export async function loadAnalyticsRecordsBeforeDate(db: Queryable, date: string): Promise<StoredTeamRecord[]> {
  const result = await db.query(ANALYTICS_RECORDS_BEFORE_DATE_SQL, [date]);
  const records: StoredTeamRecord[] = [];
  for (const row of result.rows) {
    const season = integer(row.season);
    const teamId = text(row.team_id);
    const wins = integer(row.wins);
    const losses = integer(row.losses);
    if (season == null || !teamId || wins == null || losses == null) continue;
    records.push({ season, teamId, wins, losses });
  }
  return records;
}

function withoutRecord(team: ScoreboardGame['home']): ScoreboardGame['home'] {
  const { record: _record, ...rest } = team;
  return rest;
}

/** Replace display records with the analytics as-of records. A failed read omits records. */
export function applyAnalyticsRecords(
  games: readonly ScoreboardGame[],
  records: readonly StoredTeamRecord[] | undefined
): ScoreboardGame[] {
  const byTeam = new Map((records ?? []).map((record) => [`${record.season}:${record.teamId}`, record]));
  return games.map((game) => {
    if (!records || game.season_type === 'preseason') {
      return { ...game, home: withoutRecord(game.home), visitor: withoutRecord(game.visitor) };
    }
    const home = byTeam.get(`${game.season}:${game.home.provider_team_id}`);
    const visitor = byTeam.get(`${game.season}:${game.visitor.provider_team_id}`);
    return {
      ...game,
      home: { ...game.home, record: { wins: home?.wins ?? 0, losses: home?.losses ?? 0 } },
      visitor: { ...game.visitor, record: { wins: visitor?.wins ?? 0, losses: visitor?.losses ?? 0 } },
    };
  });
}

export type CountingBoxLine = Omit<ScoreboardPlayerLine, 'gameId'> & { gameId: string };

export const ANALYTICS_COUNTING_LINES_SQL = `
select l.game_id::text as game_id,
       l.player_id::text as player_id,
       l.team_id::text as team_id,
       p.full_name as name,
       l.minutes::text as minutes,
       l.points::int as pts,
       l.rebounds::int as reb,
       l.assists::int as ast,
       l.field_goals_made::int as fgm,
       l.field_goals_attempted::int as fga,
       l.three_pointers_made::int as fg3m,
       l.three_pointers_attempted::int as fg3a,
       l.free_throws_made::int as ftm,
       l.free_throws_attempted::int as fta,
       l.offensive_rebounds::int as oreb,
       l.defensive_rebounds::int as dreb
  from analytics.player_game_logs l
  join analytics.games g on g.game_id::text = l.game_id::text
  left join analytics.players p on p.player_id::text = l.player_id::text
 where g.status = 'Final'
   and (g.start_time at time zone 'America/New_York')::date = $1::date
   and (l.points is not null or (l.minutes is not null and l.minutes::text not in ('0', '00', '0:00', '00:00', '0.0')))
`;

function countingLineFromRow(row: Record<string, unknown>): CountingBoxLine | null {
  const gameId = text(row.game_id);
  const playerId = text(row.player_id);
  const teamId = text(row.team_id);
  if (!gameId || !playerId || !teamId) return null;
  return {
    gameId,
    playerId,
    teamId,
    name: text(row.name),
    min: text(row.minutes),
    pts: integer(row.pts),
    reb: integer(row.reb),
    ast: integer(row.ast),
    fgm: integer(row.fgm),
    fga: integer(row.fga),
    fg3m: integer(row.fg3m),
    fg3a: integer(row.fg3a),
    ftm: integer(row.ftm),
    fta: integer(row.fta),
    oreb: integer(row.oreb),
    dreb: integer(row.dreb),
  };
}

export async function loadCountingLinesForDate(db: Queryable, date: string): Promise<CountingBoxLine[]> {
  const result = await db.query(ANALYTICS_COUNTING_LINES_SQL, [date]);
  const lines: CountingBoxLine[] = [];
  const seen = new Set<string>();
  for (const row of result.rows) {
    const line = countingLineFromRow(row);
    if (!line) continue;
    const key = `${line.gameId}:${line.playerId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(line);
  }
  return lines;
}

/**
 * Confirmed analytics finals show their counting lines.
 * Completeness stays final_unverified: period splits and provider box checks are absent.
 * A final with no lines stays none. Live games are unchanged.
 */
export function attachCountingBoxes(
  games: readonly ScoreboardGame[],
  lines: readonly CountingBoxLine[]
): ScoreboardGame[] {
  const byGame = new Map<string, Array<Omit<ScoreboardPlayerLine, 'gameId'>>>();
  for (const line of lines) {
    const { gameId, ...player } = line;
    const players = byGame.get(gameId) ?? [];
    players.push(player);
    byGame.set(gameId, players);
  }
  return games.map((game) => {
    if (game.result_source !== 'analytics_final') return game;
    const players = byGame.get(game.game_id) ?? [];
    if (players.length === 0) {
      return { ...game, box_score: { completeness: 'none', acquired_at: null, players: [] } };
    }
    return {
      ...game,
      box_score: { completeness: 'final_unverified', acquired_at: null, players },
    };
  });
}
