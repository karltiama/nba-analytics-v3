/**
 * Read-only loads for the dashboard live updates feed.
 * Reads stored injury and DraftKings odds history. Does not call a provider and does not write.
 */

import { query } from '@/lib/db';
import {
  buildInjuryUpdates,
  buildLineUpdates,
  mergeLiveUpdates,
  type InjuryHistoryRow,
  type LiveUpdatesResponse,
  type OddsHistoryRow,
  type SlateGameRow,
} from '@/lib/dashboard/live-updates';

/** Games on one Eastern date, with team abbreviations. */
export const LIVE_UPDATES_GAMES_SQL = `
SELECT
  g.game_id::text AS game_id,
  g.home_team_id::text AS home_team_id,
  g.away_team_id::text AS away_team_id,
  ht.abbreviation AS home_abbr,
  at.abbreviation AS away_abbr
FROM analytics.games g
JOIN analytics.teams ht ON ht.team_id = g.home_team_id
JOIN analytics.teams at ON at.team_id = g.away_team_id
WHERE (g.start_time AT TIME ZONE 'America/New_York')::date = $1::date
`;

/**
 * Injury history rows recorded since midnight ET on the date, each with the
 * player's previous status. The 14-day lookback only supplies that previous row.
 */
export const LIVE_UPDATES_INJURIES_SQL = `
WITH since AS (
  SELECT ($2::date::timestamp AT TIME ZONE 'America/New_York') AS at
),
h AS (
  SELECT
    h.id,
    h.player_id,
    h.team_id,
    h.status,
    h.description,
    h.snapshot_at,
    LAG(h.status) OVER w AS prev_status,
    LAG(h.id) OVER w AS prev_id
  FROM analytics.player_injury_status_history h, since
  WHERE h.team_id = ANY($1::text[])
    AND h.snapshot_at >= since.at - interval '14 days'
  WINDOW w AS (PARTITION BY h.player_id ORDER BY h.snapshot_at, h.id)
)
SELECT
  h.id::text AS id,
  h.player_id,
  p.full_name,
  h.team_id,
  h.status,
  h.prev_status,
  (h.prev_id IS NOT NULL) AS has_prev,
  h.description,
  h.snapshot_at
FROM h
CROSS JOIN since
LEFT JOIN analytics.players p ON p.player_id = h.player_id
WHERE h.snapshot_at >= since.at
ORDER BY h.snapshot_at DESC, h.id DESC
LIMIT 200
`;

/** DraftKings snapshots recorded since midnight ET on the date, each with the snapshot before it. */
export const LIVE_UPDATES_ODDS_SQL = `
WITH o AS (
  SELECT
    o.game_id::text AS game_id,
    o.snapshot_at,
    o.home_spread,
    o.total,
    o.home_moneyline,
    o.away_moneyline,
    LAG(o.home_spread) OVER w AS prev_home_spread,
    LAG(o.total) OVER w AS prev_total,
    LAG(o.home_moneyline) OVER w AS prev_home_moneyline,
    LAG(o.away_moneyline) OVER w AS prev_away_moneyline,
    LAG(o.snapshot_at) OVER w AS prev_snapshot_at
  FROM analytics.game_odds_history o
  WHERE lower(o.vendor) = 'draftkings'
    AND o.game_id::text = ANY($1::text[])
  WINDOW w AS (PARTITION BY o.game_id ORDER BY o.snapshot_at, o.id)
)
SELECT *
FROM o
WHERE o.prev_snapshot_at IS NOT NULL
  AND o.snapshot_at >= ($2::date::timestamp AT TIME ZONE 'America/New_York')
ORDER BY o.snapshot_at DESC
LIMIT 200
`;

export async function loadLiveUpdates(date: string, asOf: Date): Promise<LiveUpdatesResponse> {
  const games = await query<SlateGameRow>(LIVE_UPDATES_GAMES_SQL, [date]);
  if (games.length === 0) return { date, asOf: asOf.toISOString(), updates: [] };

  const teamIds = [...new Set(games.flatMap((game) => [game.home_team_id, game.away_team_id]))];
  const gameIds = games.map((game) => game.game_id);
  const [injuryRows, oddsRows] = await Promise.all([
    query<InjuryHistoryRow>(LIVE_UPDATES_INJURIES_SQL, [teamIds, date]),
    query<OddsHistoryRow>(LIVE_UPDATES_ODDS_SQL, [gameIds, date]),
  ]);

  return {
    date,
    asOf: asOf.toISOString(),
    updates: mergeLiveUpdates(buildInjuryUpdates(injuryRows, games), buildLineUpdates(oddsRows, games)),
  };
}
