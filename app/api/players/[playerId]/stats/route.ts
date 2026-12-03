import { NextRequest, NextResponse } from 'next/server';
import {
  getPlayerSeasonStats,
  getPlayerPaceAdjustedStats,
  getPlayerUsageRate,
  getPlayerSplits,
} from '@/lib/players/queries';
import { getAnalyticsRecentForm, resolveAnalyticsPlayerId } from '@/lib/players/analytics-queries';
import { query } from '@/lib/db';
import { resolveTeamPageSeason } from '@/lib/teams/team-page-season';

/**
 * Player Detail Stats API
 * 
 * Returns:
 * - Player info
 * - Season totals and averages
 * - Recent form (L5, L10)
 * - Home/Away splits
 * 
 * Usage:
 *   GET /api/players/[playerId]/stats?season=2025
 */

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ playerId: string }> }
) {
  try {
    const { playerId } = await params;
    const searchParams = request.nextUrl.searchParams;
    const { season } = resolveTeamPageSeason({
      selectedSeason: searchParams.get('season'),
    });

    // Get player info
    const playerResult = await query(
      `SELECT player_id, full_name, first_name, last_name, position, height, weight, dob, active
       FROM players WHERE player_id = $1`,
      [playerId]
    );

    if (playerResult.length === 0) {
      return NextResponse.json(
        { error: 'Player not found' },
        { status: 404 }
      );
    }

    const player = playerResult[0];

    // Get all stats in parallel
    const analyticsPlayerId = await resolveAnalyticsPlayerId(playerId);
    const [seasonStats, paceAdjusted, usageRate, recentForm, splits] = await Promise.all([
      getPlayerSeasonStats(playerId, season),
      getPlayerPaceAdjustedStats(playerId, season),
      getPlayerUsageRate(playerId, season),
      analyticsPlayerId ? getAnalyticsRecentForm(analyticsPlayerId, season) : Promise.resolve(null),
      getPlayerSplits(playerId, season),
    ]);

    return NextResponse.json({
      player,
      season,
      season_stats: seasonStats,
      pace_adjusted: paceAdjusted,
      usage_rate: usageRate,
      recent_form: recentForm,
      splits,
    });
  } catch (error: any) {
    console.error('Error fetching player stats:', error);
    return NextResponse.json(
      { error: 'Failed to fetch player stats', message: error.message },
      { status: 500 }
    );
  }
}


