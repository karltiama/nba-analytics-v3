/**
 * Serving-only overlay. Confirmed analytics finals replace a stale display
 * lifecycle for the response. This does not write display rows, request ids,
 * or odds.
 */

import { SCOREBOARD_PROVIDER, type ScoreboardGame } from './contract';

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
