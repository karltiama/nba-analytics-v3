import { NextRequest, NextResponse } from 'next/server';
import { getAnalyticsUpcomingGames } from '@/lib/teams/analytics-product';

/**
 * Upcoming games and the current analytics season record entering each game.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ teamId: string }> }
) {
  try {
    const { teamId } = await params;
    const limit = parseInt(request.nextUrl.searchParams.get('limit') || '5', 10);
    const games = await getAnalyticsUpcomingGames(teamId, Number.isFinite(limit) ? limit : 5);
    return NextResponse.json({ games, source: 'analytics' });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to fetch upcoming games';
    console.error('Error fetching upcoming games:', error);
    return NextResponse.json({ error: 'Failed to fetch upcoming games', message }, { status: 500 });
  }
}
