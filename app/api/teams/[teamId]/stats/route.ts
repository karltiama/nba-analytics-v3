import { NextRequest, NextResponse } from 'next/server';
import { getAnalyticsTeamStats } from '@/lib/teams/analytics-product';
import { resolveTeamPageSeason } from '@/lib/teams/team-page-season';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ teamId: string }> }
) {
  try {
    const { teamId } = await params;
    const { season } = resolveTeamPageSeason({
      selectedSeason: request.nextUrl.searchParams.get('season'),
    });
    const stats = await getAnalyticsTeamStats(teamId, season);
    if (!stats) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 });
    }
    return NextResponse.json(stats);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to fetch team stats';
    console.error('Error fetching team stats:', error);
    return NextResponse.json({ error: 'Failed to fetch team stats', message }, { status: 500 });
  }
}
