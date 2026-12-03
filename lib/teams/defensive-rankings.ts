import { query } from '@/lib/db';

const FINALS = `
  FROM analytics.team_game_stats tgs
  JOIN analytics.games g ON g.game_id = tgs.game_id
  JOIN analytics.team_game_stats opp
    ON opp.game_id = tgs.game_id AND opp.team_id <> tgs.team_id
  JOIN analytics.teams t ON t.team_id = tgs.team_id
  WHERE g.status = 'Final'
    AND upper(coalesce(g.season_phase, 'REGULAR')) IN ('REGULAR', 'IST')
    AND (g.start_time IS NULL OR g.start_time <= now())
    AND tgs.points_allowed IS NOT NULL
`;

/**
 * Current-season defensive ranks from analytics team counting lines.
 * Field-goal percentages are season makes divided by season attempts.
 * A team with fewer than five finals is left out of the ranking.
 */
export async function getAllTeamsDefensiveRankings(season: string | null = null) {
  const params: string[] = [];
  let seasonSql = '';
  if (season) {
    params.push(season);
    seasonSql = ` AND tgs.season = $1`;
  }

  const sql = `
    WITH team_defensive_stats AS (
      SELECT
        tgs.team_id,
        t.abbreviation,
        t.full_name,
        t.conference,
        t.division,
        AVG(tgs.points_allowed) AS points_allowed_per_game,
        AVG(opp.team_rebounds) AS rebounds_allowed_per_game,
        AVG(opp.team_assists) AS assists_allowed_per_game,
        SUM(opp.team_fgm)::numeric / NULLIF(SUM(opp.team_fga), 0) * 100 AS fg_pct_allowed,
        SUM(opp.team_3pm)::numeric / NULLIF(SUM(opp.team_3pa), 0) * 100 AS three_pct_allowed,
        COUNT(DISTINCT tgs.game_id) AS games_played
      ${FINALS}
      ${seasonSql}
      GROUP BY tgs.team_id, t.abbreviation, t.full_name, t.conference, t.division
      HAVING COUNT(DISTINCT tgs.game_id) >= 5
    )
    SELECT
      team_id,
      abbreviation,
      full_name,
      conference,
      division,
      points_allowed_per_game,
      rebounds_allowed_per_game,
      assists_allowed_per_game,
      fg_pct_allowed,
      three_pct_allowed,
      games_played,
      RANK() OVER (ORDER BY points_allowed_per_game ASC NULLS LAST) AS points_allowed_rank,
      RANK() OVER (ORDER BY rebounds_allowed_per_game ASC NULLS LAST) AS rebounds_allowed_rank,
      RANK() OVER (ORDER BY assists_allowed_per_game ASC NULLS LAST) AS assists_allowed_rank,
      RANK() OVER (ORDER BY fg_pct_allowed ASC NULLS LAST) AS fg_pct_allowed_rank,
      RANK() OVER (ORDER BY three_pct_allowed ASC NULLS LAST) AS three_pct_allowed_rank
    FROM team_defensive_stats
    ORDER BY points_allowed_rank ASC, full_name ASC
  `;

  return query(sql, params);
}

export async function getMultipleOpponentDefensiveRankings(
  teamIds: string[],
  season: string | null = null
): Promise<Record<string, Record<string, number | null>>> {
  if (teamIds.length === 0) return {};
  const rows = await getAllTeamsDefensiveRankings(season);
  const wanted = new Set(teamIds.map(String));
  const rankings: Record<string, Record<string, number | null>> = {};
  for (const row of rows) {
    const teamId = String(row.team_id);
    if (!wanted.has(teamId)) continue;
    rankings[teamId] = {
      points_allowed_rank: numberOrNull(row.points_allowed_rank),
      rebounds_allowed_rank: numberOrNull(row.rebounds_allowed_rank),
      assists_allowed_rank: numberOrNull(row.assists_allowed_rank),
      fg_pct_allowed_rank: numberOrNull(row.fg_pct_allowed_rank),
      three_pct_allowed_rank: numberOrNull(row.three_pct_allowed_rank),
      points_allowed_per_game: numberOrNull(row.points_allowed_per_game),
      rebounds_allowed_per_game: numberOrNull(row.rebounds_allowed_per_game),
      assists_allowed_per_game: numberOrNull(row.assists_allowed_per_game),
      fg_pct_allowed: numberOrNull(row.fg_pct_allowed),
      three_pct_allowed: numberOrNull(row.three_pct_allowed),
    };
  }
  return rankings;
}

function numberOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
