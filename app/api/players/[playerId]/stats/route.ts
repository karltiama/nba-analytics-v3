import { NextRequest, NextResponse } from 'next/server';
import {
  getAnalyticsPlayerInfo,
  getAnalyticsPlayerSeasonStats,
  getAnalyticsRecentForm,
  resolveAnalyticsPlayerId,
} from '@/lib/players/analytics-queries';
import { resolveTeamPageSeason } from '@/lib/teams/team-page-season';

/**
 * Player stats from current-season analytics logs.
 * Pace, usage, and Basketball Reference splits are not served here.
 *
 * Usage:
 *   GET /api/players/[playerId]/stats?season=2026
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
    const analyticsPlayerId = await resolveAnalyticsPlayerId(playerId);
    if (!analyticsPlayerId) {
      return NextResponse.json({ error: 'Player not found' }, { status: 404 });
    }
    const [player, seasonStats, recentForm] = await Promise.all([
      getAnalyticsPlayerInfo(analyticsPlayerId),
      getAnalyticsPlayerSeasonStats(analyticsPlayerId, season),
      getAnalyticsRecentForm(analyticsPlayerId, season),
    ]);
    if (!player) {
      return NextResponse.json({ error: 'Player not found' }, { status: 404 });
    }

    return NextResponse.json({
      player,
      season,
      season_stats: seasonStats,
      pace_adjusted: null,
      usage_rate: null,
      recent_form: recentForm,
      splits: null,
    });
  } catch (error: any) {
    console.error('Error fetching player stats:', error);
    return NextResponse.json(
      { error: 'Failed to fetch player stats', message: error.message },
      { status: 500 }
    );
  }
}


