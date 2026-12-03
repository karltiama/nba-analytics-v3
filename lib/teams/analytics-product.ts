import { query } from '@/lib/db';
import { getAnalyticsSeason } from '@/lib/season';
import {
  getTeamById,
  getTeamRecentGames,
  getTeamSeasonAverages,
  resolveAnalyticsTeamId,
} from '@/lib/teams/analytics-queries';
import { countingPct, netRating, ratioPercent, trueShootingPct } from '@/lib/teams/analytics-metrics';
import type { TeamInfo, TeamSeasonAverages } from '@/lib/teams/types';

export type QuarterStrengths = {
  available: false;
  q1: { avg_ppg: null; rank: null };
  q2: { avg_ppg: null; rank: null };
  q3: { avg_ppg: null; rank: null };
  q4: { avg_ppg: null; rank: null };
};

const UNAVAILABLE_QUARTERS: QuarterStrengths = {
  available: false,
  q1: { avg_ppg: null, rank: null },
  q2: { avg_ppg: null, rank: null },
  q3: { avg_ppg: null, rank: null },
  q4: { avg_ppg: null, rank: null },
};

function seasonStats(averages: TeamSeasonAverages | null) {
  if (!averages) {
    return {
      games_played: 0,
      points_for: null,
      points_against: null,
      scoring_differential: null,
      pace: null,
      fg_pct: null,
      three_pct: null,
      efg_pct: null,
      true_shooting_pct: null,
      offensive_rating: null,
      defensive_rating: null,
      net_rating: null,
      usage: null,
    };
  }
  const pointsFor = averages.avg_points;
  const pointsAgainst = averages.avg_points_allowed;
  return {
    games_played: averages.games_played,
    points_for: pointsFor,
    points_against: pointsAgainst,
    scoring_differential:
      pointsFor != null && pointsAgainst != null ? pointsFor - pointsAgainst : null,
    pace: averages.avg_pace,
    fg_pct: countingPct(averages.avg_fgm, averages.avg_fga),
    three_pct: countingPct(averages.avg_3pm, averages.avg_3pa),
    efg_pct: ratioPercent(averages.avg_efg_pct),
    true_shooting_pct: trueShootingPct(pointsFor, averages.avg_fga, averages.avg_fta),
    offensive_rating: averages.avg_offensive_rating,
    defensive_rating: averages.avg_defensive_rating,
    net_rating: netRating(averages.avg_offensive_rating, averages.avg_defensive_rating),
    usage: null,
  };
}

function windowSummary(
  games: Array<{ team_points: number; points_allowed: number | null; result: 'W' | 'L' | null }>
) {
  const played = games.filter((game) => game.result != null);
  const points = played.map((game) => game.team_points).filter((value) => Number.isFinite(value));
  const allowed = played
    .map((game) => game.points_allowed)
    .filter((value): value is number => value != null && Number.isFinite(value));
  return {
    games: played.length,
    wins: played.filter((game) => game.result === 'W').length,
    losses: played.filter((game) => game.result === 'L').length,
    avg_points_for: points.length > 0 ? points.reduce((sum, value) => sum + value, 0) / points.length : null,
    avg_points_against:
      allowed.length > 0 ? allowed.reduce((sum, value) => sum + value, 0) / allowed.length : null,
  };
}

async function seasonRanks(teamId: string, season: string) {
  const rows = await query(
    `
    WITH base AS (
      SELECT team_id, avg_points, avg_points_allowed, avg_offensive_rating, avg_defensive_rating
        FROM analytics.team_season_averages
       WHERE season = $1 AND games_played > 0
    )
    SELECT team_id,
           avg_points,
           avg_points_allowed,
           avg_offensive_rating,
           avg_defensive_rating,
           RANK() OVER (ORDER BY avg_points DESC NULLS LAST) AS points_rank,
           RANK() OVER (ORDER BY avg_points_allowed ASC NULLS LAST) AS points_allowed_rank,
           RANK() OVER (ORDER BY avg_offensive_rating DESC NULLS LAST) AS offensive_rating_rank,
           RANK() OVER (ORDER BY avg_defensive_rating ASC NULLS LAST) AS defensive_rating_rank
      FROM base
    `,
    [season]
  );
  const row = rows.find((candidate) => String(candidate.team_id) === teamId);
  if (!row) {
    return {
      points_for: null,
      points_against: null,
      offensive_rank: null,
      defensive_rank: null,
      offensive_rating_rank: null,
      defensive_rating_rank: null,
    };
  }
  return {
    points_for: row.avg_points != null ? Number(row.avg_points) : null,
    points_against: row.avg_points_allowed != null ? Number(row.avg_points_allowed) : null,
    offensive_rank: Number(row.points_rank),
    defensive_rank: Number(row.points_allowed_rank),
    offensive_rating_rank:
      row.avg_offensive_rating == null ? null : Number(row.offensive_rating_rank),
    defensive_rating_rank:
      row.avg_defensive_rating == null ? null : Number(row.defensive_rating_rank),
  };
}

async function homeAwaySplits(teamId: string, season: string) {
  const rows = await query(
    `
    SELECT tgs.is_home,
           COUNT(*)::int AS games,
           AVG(tgs.team_points) AS points_for,
           AVG(tgs.points_allowed) AS points_against
      FROM analytics.team_game_stats tgs
      JOIN analytics.games g ON g.game_id = tgs.game_id
     WHERE tgs.team_id = $1
       AND tgs.season = $2
       AND g.status = 'Final'
       AND upper(coalesce(g.season_phase, 'REGULAR')) IN ('REGULAR', 'IST')
       AND tgs.result IS NOT NULL
     GROUP BY tgs.is_home
    `,
    [teamId, season]
  );
  const splits: { home: Record<string, number | null>; away: Record<string, number | null> } = {
    home: {},
    away: {},
  };
  for (const row of rows) {
    const side = row.is_home ? splits.home : splits.away;
    side.games = Number(row.games);
    side.points_for = row.points_for != null ? Number(row.points_for) : null;
    side.points_against = row.points_against != null ? Number(row.points_against) : null;
  }
  return splits;
}

export async function getAnalyticsTeamStats(teamId: string, season: string) {
  const analyticsTeamId = await resolveAnalyticsTeamId(teamId);
  if (!analyticsTeamId) return null;
  const [averages, recent, rankings, splits] = await Promise.all([
    getTeamSeasonAverages(analyticsTeamId, season),
    getTeamRecentGames(analyticsTeamId, 20, season),
    seasonRanks(analyticsTeamId, season),
    homeAwaySplits(analyticsTeamId, season),
  ]);
  const record = averages
    ? {
        games_played: averages.games_played,
        wins: averages.wins,
        losses: averages.losses,
        home_wins: averages.home_wins,
        home_losses: averages.home_losses,
        away_wins: averages.away_wins,
        away_losses: averages.away_losses,
      }
    : null;
  return {
    team_id: analyticsTeamId,
    season,
    source: 'analytics',
    season_stats: seasonStats(averages),
    season_record: record,
    rankings,
    splits,
    recent_form: {
      last_5: windowSummary(recent.slice(0, 5)),
      last_10: windowSummary(recent.slice(0, 10)),
      last_20: windowSummary(recent.slice(0, 20)),
    },
    quarter_strengths: UNAVAILABLE_QUARTERS,
    unavailable: ['usage', 'period_splits'],
  };
}

export async function getAnalyticsUpcomingGames(teamId: string, limit: number) {
  const analyticsTeamId = await resolveAnalyticsTeamId(teamId);
  if (!analyticsTeamId) return [];
  const season = getAnalyticsSeason();
  return query(
    `
    SELECT
      g.game_id,
      g.start_time,
      (g.start_time AT TIME ZONE 'America/New_York')::date AS game_date,
      g.status,
      CASE WHEN g.home_team_id = $1 THEN g.away_team_id ELSE g.home_team_id END AS opponent_team_id,
      CASE WHEN g.home_team_id = $1 THEN away.abbreviation ELSE home.abbreviation END AS opponent_abbr,
      CASE WHEN g.home_team_id = $1 THEN away.full_name ELSE home.full_name END AS opponent_name,
      (g.home_team_id = $1) AS is_home,
      NULL::text AS venue,
      self_avg.wins AS team_wins,
      self_avg.losses AS team_losses,
      opp_avg.wins AS opponent_wins,
      opp_avg.losses AS opponent_losses
    FROM analytics.games g
    JOIN analytics.teams home ON home.team_id = g.home_team_id
    JOIN analytics.teams away ON away.team_id = g.away_team_id
    LEFT JOIN analytics.team_season_averages self_avg
      ON self_avg.team_id = $1 AND self_avg.season = $3
    LEFT JOIN analytics.team_season_averages opp_avg
      ON opp_avg.team_id = CASE WHEN g.home_team_id = $1 THEN g.away_team_id ELSE g.home_team_id END
     AND opp_avg.season = $3
    WHERE (g.home_team_id = $1 OR g.away_team_id = $1)
      AND g.status IS DISTINCT FROM 'Final'
      AND g.start_time > now()
    ORDER BY g.start_time ASC
    LIMIT $2
    `,
    [analyticsTeamId, limit, season]
  );
}

export type AnalyticsTeamInsight = {
  team: TeamInfo;
  gamesPlayed: number;
  avgPointsFor: number | null;
  avgPointsAgainst: number | null;
  fgPct: number | null;
  threePct: number | null;
  last5Wins: number;
  last5Losses: number;
  last5Games: number;
  offensiveRating: number | null;
  defensiveRating: number | null;
  offensiveRatingRank: number | null;
  defensiveRatingRank: number | null;
};

export async function getAnalyticsTeamInsight(teamId: string, season: string): Promise<AnalyticsTeamInsight | null> {
  const analyticsTeamId = await resolveAnalyticsTeamId(teamId);
  if (!analyticsTeamId) return null;
  const team = await getTeamById(analyticsTeamId);
  if (!team) return null;
  const [averages, recent, rankings] = await Promise.all([
    getTeamSeasonAverages(analyticsTeamId, season),
    getTeamRecentGames(analyticsTeamId, 5, season),
    seasonRanks(analyticsTeamId, season),
  ]);
  const stats = seasonStats(averages);
  const last5 = windowSummary(recent);
  return {
    team,
    gamesPlayed: stats.games_played,
    avgPointsFor: stats.points_for,
    avgPointsAgainst: stats.points_against,
    fgPct: stats.fg_pct,
    threePct: stats.three_pct,
    last5Wins: last5.wins,
    last5Losses: last5.losses,
    last5Games: last5.games,
    offensiveRating: stats.offensive_rating,
    defensiveRating: stats.defensive_rating,
    offensiveRatingRank: rankings.offensive_rating_rank,
    defensiveRatingRank: rankings.defensive_rating_rank,
  };
}
