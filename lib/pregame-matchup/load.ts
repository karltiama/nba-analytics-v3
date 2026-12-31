/**
 * Server-only loader. Reads one scoreboard game and the 2025–26 regular-season window.
 * Does not write, and does not call a provider.
 */

import { formatTipoffEt } from '@/lib/betting/format-tipoff-et';
import { CANONICAL_CURRENT_ODDS_SQL, canonicalCurrentOddsQuote, type StoredOddsSourceRow } from '@/lib/dashboard/stored-odds';
import type { StoredScoreboardGame } from '@/lib/scoreboard/contract';
import { loadCardContext } from '@/lib/scoreboard/card-context/load';
import { isScoreboardCardContextEnabled, isScoreboardMarketServingEnabled } from '@/lib/scoreboard/flags';
import { formatObservedAt, lifecycleLabel, seasonLabel } from '@/lib/scoreboard/present';
import { createPgScoreboardStore, type ScoreboardStore } from '@/lib/scoreboard/store';
import type { PlayerSumRow, TeamSumRow } from './aggregate';
import { buildPregameMatchup, type CurrentSeasonInput, type MatchupGameContext, type PregameMatchupModel } from './compose';
import { playerRow, teamRow } from './rows';
import { dashboardReturnHref, parseSlateDate, scoreboardMatchupHref } from './href';
import { currentSeasonTeamQuery, historicalPlayerQuery, historicalTeamQuery, teamIdentityQuery } from './queries';
import { resolveMatchupQuote, type MatchupQuoteResult } from './quote';
import type { StoredOddsQuote } from '@/lib/scoreboard/contract';
import { presentRoster } from './roster';
import { loadRosterContinuity } from './roster-load';
import { currentSeasonWindow, historicalWindow } from './window';
import { buildInjuryReport, type InjuryReport } from './injury-report';
import { minutesDecimalSql } from '@/lib/players/minutes-sql';
import { seasonSpan } from './compose';
import { buildStarters, type StarterRow, type StartersModel } from './starters';
import { buildStarterQ1, STARTER_Q1_SQL, starterPlayerIds, type StarterQ1Model } from './q1-scoring';
import { buildCurrentPlayers, type CurrentPlayers } from './current-players';
import { closingLine, consensusQuote, type BookOddsRow } from './odds-consensus';
import { buildGameRecap, type GameRecap } from './recap';
import { gamePhase } from '@/lib/scoreboard/game-pulse';
import { ARCHIVE_GAME_SQL, archiveGameFromRow, archiveSeasonLabel, archiveWhenLabel, type ArchiveGame } from './archive';

/** Start polling the live board this long before tip, so it appears at tip without a reload. */
export const LIVE_WATCH_LEAD_MINUTES = 30;

type Sql = (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

async function defaultPool() {
  const { default: pool } = await import('@/lib/db');
  return pool;
}

async function loadCurrentSeason(run: Sql, game: StoredScoreboardGame): Promise<CurrentSeasonInput | null> {
  const window = currentSeasonWindow(String(game.season), game.etDate);
  if (!window) return null;
  try {
    const query = currentSeasonTeamQuery(window);
    const rows = await run(query.text, query.params);
    return { season: window.season, teamRows: rows.map(teamRow).filter((row): row is TeamSumRow => row != null) };
  } catch {
    return null;
  }
}

/** Same read as the scoreboard card context, for this one game. Off unless the card flag is on. */
async function loadGameContext(
  run: Sql,
  game: StoredScoreboardGame,
  now: Date,
  env: Record<string, string | undefined>
): Promise<MatchupGameContext | null> {
  if (!isScoreboardCardContextEnabled(env)) return null;
  try {
    const byId = await loadCardContext({ games: [game], query: run, now, env });
    const entry = byId[game.gameId];
    if (!entry) return null;
    return {
      schedule: entry.schedule.status === 'ready' ? entry.schedule.text : null,
      injuries: {
        status: entry.injuries.status,
        text: entry.injuries.text,
        asOfLabel: entry.injuries.as_of_label,
        teams: entry.injuries.teams,
      },
    };
  } catch {
    return null;
  }
}

const INJURY_REPORT_ROWS_SQL = `
  SELECT i.player_id::text AS player_id, i.team_id::text AS team_id, i.status, i.description, i.return_date_raw,
         i.snapshot_at, COALESCE(NULLIF(TRIM(p.full_name), ''), i.player_id::text) AS name
  FROM analytics.player_injury_status_current i
  LEFT JOIN analytics.players p ON p.player_id = i.player_id::text
  WHERE i.team_id::text = ANY($1)`;

const INJURY_REPORT_FEED_SQL = `SELECT max(snapshot_at) AS snapshot_at FROM analytics.player_injury_status_current`;

/** This season's finished regular-season and NBA Cup games for both teams, by ET date. */
const INJURY_REPORT_TEAM_GAMES_SQL = `
  SELECT t.team_id, (g.start_time AT TIME ZONE 'America/New_York')::date::text AS game_date
  FROM analytics.games g
  CROSS JOIN LATERAL (VALUES (g.home_team_id::text), (g.away_team_id::text)) AS t(team_id)
  WHERE g.season = $1
    AND g.status = 'Final'
    AND upper(coalesce(g.season_phase, '')) IN ('REGULAR', 'IST')
    AND t.team_id = ANY($2)
    AND (g.start_time AT TIME ZONE 'America/New_York')::date < $3::date`;

const INJURY_REPORT_LOGS_SQL = `
  SELECT player_id, team_id, season, game_date::text AS game_date, minutes
  FROM analytics.player_game_logs
  WHERE player_id = ANY($1) AND season = ANY($2) AND game_date < $3::date`;

/** Who plays for these teams, and how much, this season and last. Feeds the WOWY teammate links. */
const INJURY_REPORT_ROTATION_SQL = `
  SELECT l.player_id, l.team_id, l.season,
         COALESCE(NULLIF(TRIM(MAX(p.full_name)), ''), l.player_id) AS name,
         count(*)::int AS games,
         avg(${minutesDecimalSql('l.minutes')})::float8 AS avg_minutes
  FROM analytics.player_game_logs l
  LEFT JOIN analytics.players p ON p.player_id = l.player_id
  WHERE l.team_id = ANY($1) AND l.season = ANY($2) AND l.game_date < $3::date
    AND ${minutesDecimalSql('l.minutes')} > 0
  GROUP BY l.player_id, l.team_id, l.season`;

/** This season's certified starters for both teams, before this game (post-tip confirmed, from BDL lineups). */
const STARTERS_SQL = `
  SELECT s.team_id, s.game_id, (g.start_time AT TIME ZONE 'America/New_York')::date::text AS game_date,
         s.player_id, COALESCE(NULLIF(TRIM(p.full_name), ''), s.player_id) AS name, s.position
  FROM analytics.game_starters s
  JOIN analytics.games g ON g.game_id = s.game_id
  LEFT JOIN analytics.players p ON p.player_id = s.player_id
  WHERE s.season = $1 AND s.team_id = ANY($2)
    AND (g.start_time AT TIME ZONE 'America/New_York')::date < $3::date`;

/** Each team's newest box-score date before this game. The starters section hides a lineup older than it. */
const TEAM_LAST_PLAYED_SQL = `
  SELECT t.team_id::text AS team_id, max(t.game_date)::text AS last_played
  FROM analytics.team_game_stats t
  WHERE t.season::text = $1 AND t.team_id::text = ANY($2::text[]) AND t.game_date < $3::date
  GROUP BY t.team_id`;

/** This game's own starters, for the postgame recap. */
const GAME_STARTERS_SQL = `
  SELECT s.team_id, s.player_id, COALESCE(NULLIF(TRIM(p.full_name), ''), s.player_id) AS name
  FROM analytics.game_starters s
  LEFT JOIN analytics.players p ON p.player_id = s.player_id
  WHERE s.game_id = $1
  ORDER BY s.team_id, s.player_id`;

/** This game's box score lines, the same source as the game page's final box score. */
const GAME_BOX_SQL = `
  SELECT l.team_id, l.player_id, COALESCE(NULLIF(TRIM(p.full_name), ''), l.player_id) AS name, l.minutes,
         l.points, l.rebounds, l.assists, l.steals, l.blocks, l.turnovers,
         l.field_goals_made, l.field_goals_attempted, l.three_pointers_made, l.three_pointers_attempted,
         l.free_throws_made, l.free_throws_attempted, l.plus_minus
  FROM analytics.player_game_logs l
  LEFT JOIN analytics.players p ON p.player_id = l.player_id
  WHERE l.game_id = $1`;

/** Each player's latest team this season, and whether he played at all last season. */
const PLAYER_SEASONS_SQL = `
  SELECT player_id,
         (array_agg(team_id ORDER BY game_date DESC) FILTER (WHERE season = $1))[1] AS latest_team,
         bool_or(season = $2) AS played_prior
  FROM analytics.player_game_logs
  WHERE player_id = ANY($3) AND season = ANY(ARRAY[$1, $2]) AND game_date < $4::date
  GROUP BY player_id`;

async function loadCurrentPlayers(
  run: Sql,
  game: StoredScoreboardGame,
  awayAbbr: string,
  homeAbbr: string,
  current: CurrentSeasonInput | null,
  priorRows: PlayerSumRow[],
  injuries: InjuryReport | null
): Promise<CurrentPlayers | null> {
  const window = currentSeasonWindow(String(game.season), game.etDate);
  if (!window) return null;
  try {
    const query = historicalPlayerQuery(
      { season: window.season, startInclusive: window.startInclusive, endExclusive: window.endExclusive, excludeDate: window.excludeDate ?? '1900-01-01' },
      [game.visitorTeamId, game.homeTeamId]
    );
    const currentRows = (await run(query.text, query.params)).map(playerRow).filter((row): row is PlayerSumRow => row != null);
    if (currentRows.length === 0) return null;
    const ids = [...new Set([...currentRows, ...priorRows].map((r) => r.playerId))];
    const seasons = await run(PLAYER_SEASONS_SQL, [window.season, String(game.season - 1), ids, game.etDate]);
    return buildCurrentPlayers({
      seasonLabel: seasonSpan(window.season),
      priorLabel: seasonSpan(String(game.season - 1)),
      teams: [
        { teamId: game.visitorTeamId, abbr: awayAbbr },
        { teamId: game.homeTeamId, abbr: homeAbbr },
      ],
      currentRows,
      priorRows,
      latestTeam: new Map(seasons.filter((r) => r.latest_team != null).map((r) => [String(r.player_id), String(r.latest_team)])),
      playedLastSeason: new Set(seasons.filter((r) => r.played_prior === true).map((r) => String(r.player_id))),
      teamGames: new Map((current?.teamRows ?? []).map((r) => [r.teamId, r.games])),
      injuries,
    });
  } catch {
    return null;
  }
}

/** Every sportsbook snapshot the odds job stored for this game. */
const BOOK_ODDS_SQL = `
  SELECT h.vendor, h.snapshot_at, h.home_moneyline, h.away_moneyline, h.home_spread, h.home_spread_odds, h.away_spread_odds,
         h.total, h.over_odds, h.under_odds, r.pulled_at
  FROM analytics.game_odds_history h
  LEFT JOIN raw.odds_pull_runs r ON r.pull_run_id = h.pull_run_id
  WHERE h.game_id = $1`;

const numOrNull = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

async function loadBookOdds(run: Sql, gameId: string): Promise<BookOddsRow[]> {
  try {
    const rows = await run(BOOK_ODDS_SQL, [gameId]);
    return rows.map((r) => ({
      vendor: String(r.vendor ?? ''),
      snapshotAt: r.snapshot_at instanceof Date ? r.snapshot_at.toISOString() : String(r.snapshot_at ?? ''),
      homeMoneyline: numOrNull(r.home_moneyline),
      awayMoneyline: numOrNull(r.away_moneyline),
      homeSpread: numOrNull(r.home_spread),
      homeSpreadOdds: numOrNull(r.home_spread_odds),
      awaySpreadOdds: numOrNull(r.away_spread_odds),
      total: numOrNull(r.total),
      overOdds: numOrNull(r.over_odds),
      underOdds: numOrNull(r.under_odds),
      pulledAt: r.pulled_at instanceof Date ? r.pulled_at.toISOString() : r.pulled_at == null ? null : String(r.pulled_at),
    }));
  } catch {
    return [];
  }
}

async function loadStarterRows(
  run: Sql,
  game: { season: number | string; visitorTeamId: string; homeTeamId: string; etDate: string }
): Promise<StarterRow[] | null> {
  try {
    const rows = await run(STARTERS_SQL, [String(game.season), [game.visitorTeamId, game.homeTeamId], game.etDate]);
    return rows.map((r) => ({
      teamId: String(r.team_id),
      gameId: String(r.game_id),
      date: String(r.game_date),
      playerId: String(r.player_id),
      name: String(r.name),
      position: r.position == null || String(r.position).trim() === '' ? null : String(r.position),
    }));
  } catch {
    return null;
  }
}

/** Null when the read fails: the starters section then shows the newest lineup without the age check. */
async function loadTeamLastPlayed(
  run: Sql,
  game: { season: number | string; visitorTeamId: string; homeTeamId: string; etDate: string }
): Promise<Record<string, string> | null> {
  try {
    const rows = await run(TEAM_LAST_PLAYED_SQL, [String(game.season), [game.visitorTeamId, game.homeTeamId], game.etDate]);
    const out: Record<string, string> = {};
    for (const r of rows) if (r.last_played != null) out[String(r.team_id)] = String(r.last_played);
    return out;
  } catch {
    return null;
  }
}

const str = (v: unknown): string => (v == null ? '' : String(v));
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

/** Every listed player on both teams with how long he has been out. Null when the read fails. */
/** Q1 scoring for the starters section's players, this season and last. Null when the read fails. */
async function loadStarterQ1(
  run: Sql,
  game: { season: number | string; etDate: string },
  starters: StartersModel | null
): Promise<StarterQ1Model | null> {
  if (!starters) return null;
  const playerIds = starterPlayerIds(starters);
  if (playerIds.length === 0) return null;
  const season = String(game.season);
  const previous = String(Number(season) - 1);
  try {
    const rows = await run(STARTER_Q1_SQL, [playerIds, [season, previous], game.etDate]);
    return buildStarterQ1({
      season,
      seasonLabel: seasonSpan(season),
      previousSeasonLabel: seasonSpan(previous),
      playerIds,
      rows: rows.map((r) => ({
        playerId: String(r.player_id),
        season: String(r.season),
        date: String(r.game_date),
        gameId: String(r.game_id),
        q1Points: Number(r.q1_points) || 0,
      })),
    });
  } catch {
    return null;
  }
}

async function loadInjuryReport(
  run: Sql,
  game: StoredScoreboardGame,
  awayAbbr: string,
  homeAbbr: string,
  now: Date,
  env: Record<string, string | undefined>
): Promise<InjuryReport | null> {
  try {
    const season = String(game.season);
    const priorSeason = String(game.season - 1);
    const teamIds = [game.visitorTeamId, game.homeTeamId];
    const [injuryRows, feedRows, gameRows, rotationRows] = await Promise.all([
      run(INJURY_REPORT_ROWS_SQL, [teamIds]),
      run(INJURY_REPORT_FEED_SQL, []),
      run(INJURY_REPORT_TEAM_GAMES_SQL, [season, teamIds, game.etDate]),
      run(INJURY_REPORT_ROTATION_SQL, [teamIds, [season, priorSeason], game.etDate]).catch(() => []),
    ]);
    const playerIds = [...new Set(injuryRows.map((r) => str(r.player_id)).filter(Boolean))];
    const logRows =
      playerIds.length > 0 ? await run(INJURY_REPORT_LOGS_SQL, [playerIds, [season, priorSeason], game.etDate]) : [];
    return buildInjuryReport({
      gameEtDate: game.etDate,
      season,
      priorSeason,
      seasonLabel: seasonSpan(season),
      priorSeasonLabel: seasonSpan(priorSeason),
      teams: [
        { teamId: game.visitorTeamId, abbr: awayAbbr },
        { teamId: game.homeTeamId, abbr: homeAbbr },
      ],
      injuries: injuryRows.map((r) => ({
        playerId: str(r.player_id),
        teamId: str(r.team_id),
        name: str(r.name),
        status: r.status == null ? null : String(r.status),
        description: r.description == null ? null : String(r.description),
        returnDateRaw: r.return_date_raw == null ? null : String(r.return_date_raw),
        snapshotAt: iso(r.snapshot_at),
      })),
      feedSnapshotAt: iso(feedRows[0]?.snapshot_at),
      teamGames: gameRows.map((r) => ({ teamId: str(r.team_id), date: str(r.game_date) })),
      logs: logRows.map((r) => ({
        playerId: str(r.player_id),
        teamId: str(r.team_id),
        season: str(r.season),
        date: str(r.game_date),
        minutes: r.minutes == null ? null : String(r.minutes),
      })),
      rotation: rotationRows.map((r) => ({
        playerId: str(r.player_id),
        teamId: str(r.team_id),
        season: str(r.season),
        name: str(r.name),
        games: Number(r.games) || 0,
        avgMinutes: Number(r.avg_minutes) || 0,
      })),
      now,
      env,
    });
  } catch {
    return null;
  }
}

async function canonicalMatchupQuote(
  run: Sql,
  game: StoredScoreboardGame,
  now: Date,
  env: Record<string, string | undefined>,
  awayAbbr: string,
  homeAbbr: string,
  fallback: MatchupQuoteResult
): Promise<MatchupQuoteResult> {
  let rows: Record<string, unknown>[] = [];
  try {
    rows = await run(CANONICAL_CURRENT_ODDS_SQL, [[game.gameId]]);
  } catch {
    return fallback;
  }
  const quotes: StoredOddsQuote[] = [];
  for (const row of rows) {
    const quote = canonicalCurrentOddsQuote(row as StoredOddsSourceRow, now);
    if (quote && quote.gameId === game.gameId) quotes.push(quote);
  }
  const next = resolveMatchupQuote({ game, quotes, now, env, awayAbbr, homeAbbr });
  if (next.quote || next.reason !== 'unavailable') return next;
  return fallback;
}

function sameAbbr(scoreboard: string | null, analytics: string | null | undefined): boolean {
  if (!scoreboard || !analytics) return false;
  return scoreboard.trim().toUpperCase() === analytics.trim().toUpperCase();
}

export async function loadPregameMatchup(input: {
  gameId: string;
  slateDate?: string | null;
  now?: Date;
  env?: Record<string, string | undefined>;
  store?: ScoreboardStore;
  query?: Sql;
}): Promise<PregameMatchupModel | null> {
  const now = input.now ?? new Date();
  const env = input.env ?? process.env;
  const store = input.store ?? createPgScoreboardStore(await defaultPool());
  const run = input.query ?? (async (text, params) => {
    const result = await (await defaultPool()).query(text, params);
    return result.rows as Record<string, unknown>[];
  });
  const game: StoredScoreboardGame | null = await store.loadGameById(input.gameId);
  if (!game) return loadArchiveMatchup(run, input.gameId, input.slateDate ?? null, now);

  const awayAbbr = game.visitorAbbr?.trim() || 'Away';
  const homeAbbr = game.homeAbbr?.trim() || 'Home';
  let quotes: Awaited<ReturnType<ScoreboardStore['loadCurrentOdds']>> = [];
  if (isScoreboardMarketServingEnabled(env)) {
    try {
      quotes = await store.loadCurrentOdds([game.gameId]);
    } catch {
      quotes = [];
    }
  }
  let quote = resolveMatchupQuote({ game, quotes, now, env, awayAbbr, homeAbbr });
  if (!quote.quote && quote.reason === 'unavailable' && isScoreboardMarketServingEnabled(env)) {
    quote = await canonicalMatchupQuote(run, game, now, env, awayAbbr, homeAbbr, quote);
  }
  if (!quote.quote && quote.reason === 'unavailable') {
    const consensus = consensusQuote({ rows: await loadBookOdds(run, game.gameId), tipAt: game.scheduledTip, now, awayAbbr, homeAbbr });
    if (consensus) quote = { quote: consensus, note: null, reason: null };
  }

  const window = historicalWindow();
  const teamQuery = historicalTeamQuery(window);
  const teamIds: [string, string] = [game.visitorTeamId, game.homeTeamId];
  const playerQuery = historicalPlayerQuery(window, teamIds);
  const identity = teamIdentityQuery(teamIds);
  const [teamResult, playerResult, identityResult, current, context, injuryReport, starterRows, teamLastPlayed] = await Promise.all([
    run(teamQuery.text, teamQuery.params),
    run(playerQuery.text, playerQuery.params),
    run(identity.text, identity.params),
    loadCurrentSeason(run, game),
    loadGameContext(run, game, now, env),
    loadInjuryReport(run, game, awayAbbr, homeAbbr, now, env),
    loadStarterRows(run, game),
    loadTeamLastPlayed(run, game),
  ]);
  const identities = new Map(
    identityResult.map((row) => [String(row.team_id), { abbreviation: row.abbreviation == null ? null : String(row.abbreviation), fullName: row.full_name == null ? null : String(row.full_name) }])
  );
  const awayIdentity = identities.get(game.visitorTeamId);
  const homeIdentity = identities.get(game.homeTeamId);
  const identityConfirmed = sameAbbr(game.visitorAbbr, awayIdentity?.abbreviation) && sameAbbr(game.homeAbbr, homeIdentity?.abbreviation);
  let roster = presentRoster({ gameDate: game.etDate, day: null, teams: [] });
  try {
    roster = await loadRosterContinuity(run, {
      gameDate: game.etDate,
      tipoffAt: game.scheduledTip,
      teamIds,
      awayAbbr,
      homeAbbr,
      window,
    });
  } catch {
    roster = presentRoster({ gameDate: game.etDate, day: null, teams: [] });
  }

  const model = buildPregameMatchup({
    gameId: game.gameId,
    awayTeamId: game.visitorTeamId,
    homeTeamId: game.homeTeamId,
    awayAbbr,
    homeAbbr,
    awayName: game.visitorName?.trim() || awayIdentity?.fullName || awayAbbr,
    homeName: game.homeName?.trim() || homeIdentity?.fullName || homeAbbr,
    tipLabel: formatTipoffEt(game.scheduledTip) || 'Tip time unavailable',
    seasonLabel: seasonLabel(game.seasonType),
    statusLabel: lifecycleLabel(game.lifecycle),
    updatedLabel: `Scoreboard ${formatObservedAt(game.lastObservedAt)}`,
    returnHref: dashboardReturnHref(parseSlateDate(input.slateDate) ?? game.etDate),
    identityConfirmed,
    teamRows: teamResult.map(teamRow).filter((row): row is TeamSumRow => row != null),
    playerRows: playerResult.map(playerRow).filter((row): row is PlayerSumRow => row != null),
    roster,
    quote,
    current,
    context,
  });
  const starters: StartersModel | null = starterRows
    ? buildStarters({
        seasonLabel: seasonSpan(String(game.season)),
        teams: [
          { teamId: game.visitorTeamId, abbr: awayAbbr },
          { teamId: game.homeTeamId, abbr: homeAbbr },
        ],
        rows: starterRows,
        injuries: injuryReport,
        lastPlayed: teamLastPlayed,
      })
    : null;
  const starterQ1 = game.lifecycle === 'final' ? null : await loadStarterQ1(run, game, starters);
  const currentPlayers = await loadCurrentPlayers(
    run,
    game,
    awayAbbr,
    homeAbbr,
    current,
    playerResult.map(playerRow).filter((row): row is PlayerSumRow => row != null),
    injuryReport
  );
  const names = { away: awayAbbr, home: homeAbbr, awayName: model.awayName, homeName: model.homeName };
  const recap =
    game.lifecycle === 'final' && game.homeScore != null && game.visitorScore != null
      ? await loadRecap(run, { ...game, homeScore: game.homeScore, visitorScore: game.visitorScore }, names, starterRows)
      : null;
  const phase = gamePhase(game.lifecycle);
  const tip = game.scheduledTip ? Date.parse(game.scheduledTip) : NaN;
  const watchLive =
    phase === 'live' || (phase === 'pregame' && Number.isFinite(tip) && now.getTime() >= tip - LIVE_WATCH_LEAD_MINUTES * 60_000);
  return { ...model, injuryReport, starters, starterQ1, currentPlayers, recap, gameDate: game.etDate, phase, watchLive };
}

/** What the recap needs from a Final game, whether it came from the scoreboard or analytics.games. */
type RecapGame = Pick<
  ArchiveGame,
  'gameId' | 'scheduledTip' | 'homeTeamId' | 'visitorTeamId' | 'homeScore' | 'visitorScore' | 'overtimePeriods'
>;

/**
 * Final games only. The closing line, starters and box score each degrade on their own when a read
 * fails: no line shows a note, no starters hides the comparison, no logs shows "not loaded yet".
 */
async function loadRecap(
  run: Sql,
  game: RecapGame,
  names: { away: string; home: string; awayName: string; homeName: string },
  priorStarters: StarterRow[] | null
): Promise<GameRecap | null> {
  const [close, starterRows, boxRows] = await Promise.all([
    loadBookOdds(run, game.gameId)
      .then((rows) => closingLine(rows, game.scheduledTip))
      .catch(() => null),
    run(GAME_STARTERS_SQL, [game.gameId]).catch(() => null),
    run(GAME_BOX_SQL, [game.gameId]).catch(() => []),
  ]);
  const teams = [
    { teamId: game.visitorTeamId, abbr: names.away, name: names.awayName },
    { teamId: game.homeTeamId, abbr: names.home, name: names.homeName },
  ].map((team) => {
    const prior = (priorStarters ?? []).filter((r) => r.teamId === team.teamId);
    const lastDate = prior.reduce<string | null>((max, r) => (max == null || r.date > max ? r.date : max), null);
    const lastGame = lastDate ? prior.filter((r) => r.date === lastDate) : [];
    const lastId = lastGame[0]?.gameId;
    const actual = (starterRows ?? [])
      .filter((r) => String(r.team_id) === team.teamId)
      .map((r) => ({ playerId: String(r.player_id), name: String(r.name) }));
    return {
      ...team,
      starters:
        actual.length > 0
          ? {
              actual,
              previous:
                lastDate && lastId
                  ? { date: lastDate, players: lastGame.filter((r) => r.gameId === lastId).map((r) => ({ playerId: r.playerId, name: r.name })) }
                  : null,
            }
          : null,
      box: boxRows
        .filter((r) => String(r.team_id) === team.teamId)
        .map((r) => ({
          playerId: String(r.player_id),
          name: String(r.name),
          minutes: r.minutes == null ? null : String(r.minutes),
          points: numOrNull(r.points),
          rebounds: numOrNull(r.rebounds),
          assists: numOrNull(r.assists),
          steals: numOrNull(r.steals),
          blocks: numOrNull(r.blocks),
          turnovers: numOrNull(r.turnovers),
          fgm: numOrNull(r.field_goals_made),
          fga: numOrNull(r.field_goals_attempted),
          tpm: numOrNull(r.three_pointers_made),
          tpa: numOrNull(r.three_pointers_attempted),
          ftm: numOrNull(r.free_throws_made),
          fta: numOrNull(r.free_throws_attempted),
          plusMinus: numOrNull(r.plus_minus),
        })),
    };
  });
  return buildGameRecap({
    awayAbbr: names.away,
    homeAbbr: names.home,
    awayScore: game.visitorScore,
    homeScore: game.homeScore,
    overtimePeriods: game.overtimePeriods,
    close,
    teams,
  });
}

async function loadArchiveGame(run: Sql, gameId: string): Promise<ArchiveGame | null> {
  try {
    return archiveGameFromRow((await run(ARCHIVE_GAME_SQL, [gameId]))[0]);
  } catch {
    return null;
  }
}

/**
 * A Final game that is not on the scoreboard (past seasons). Header and recap only: the matchup sections
 * compare against fixed 2025–26 and 2026–27 windows and today's roster and injuries, which would be wrong
 * for an old game.
 */
async function loadArchiveMatchup(
  run: Sql,
  gameId: string,
  slateDate: string | null,
  now: Date
): Promise<PregameMatchupModel | null> {
  const game = await loadArchiveGame(run, gameId);
  if (!game) return null;
  const awayAbbr = game.visitorAbbr ?? 'Away';
  const homeAbbr = game.homeAbbr ?? 'Home';
  const awayName = game.visitorName ?? awayAbbr;
  const homeName = game.homeName ?? homeAbbr;
  const consensus = consensusQuote({ rows: await loadBookOdds(run, game.gameId), tipAt: game.scheduledTip, now, awayAbbr, homeAbbr });
  const model = buildPregameMatchup({
    gameId: game.gameId,
    awayTeamId: game.visitorTeamId,
    homeTeamId: game.homeTeamId,
    awayAbbr,
    homeAbbr,
    awayName,
    homeName,
    tipLabel: archiveWhenLabel(game),
    seasonLabel: archiveSeasonLabel(game),
    statusLabel: 'Final',
    updatedLabel: 'Box score from BallDontLie',
    returnHref: dashboardReturnHref(parseSlateDate(slateDate)),
    identityConfirmed: true,
    teamRows: [],
    playerRows: [],
    roster: presentRoster({ gameDate: game.etDate, day: null, teams: [] }),
    quote: consensus ? { quote: consensus, note: null, reason: null } : { quote: null, note: null, reason: 'unavailable' },
    current: null,
    context: null,
  });
  const priorStarters = await loadStarterRows(run, game);
  const recap = await loadRecap(run, game, { away: awayAbbr, home: homeAbbr, awayName, homeName }, priorStarters);
  return {
    ...model,
    insights: [],
    contributors: null,
    injuryReport: null,
    starters: null,
    currentPlayers: null,
    recap,
    gameDate: game.etDate,
    phase: 'final',
    watchLive: false,
    archive: true,
  };
}

/**
 * For the old game page: the one-page URL for every game the matchup page renders, on the scoreboard
 * (pregame, live or Final) or a past-season Final in analytics.games. Null keeps the old page.
 */
export async function oneGamePageRedirect(gameId: string): Promise<string | null> {
  try {
    const pool = await defaultPool();
    const game = await createPgScoreboardStore(pool).loadGameById(gameId);
    if (game) return scoreboardMatchupHref(game.gameId, game.etDate);
    const run: Sql = async (text, params) => (await pool.query(text, params)).rows as Record<string, unknown>[];
    const archived = await loadArchiveGame(run, gameId);
    return archived ? scoreboardMatchupHref(archived.gameId) : null;
  } catch {
    return null;
  }
}
