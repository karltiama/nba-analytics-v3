import { NextResponse } from 'next/server';
import { getTeamById, resolveAnalyticsTeamId } from '@/lib/teams/analytics-queries';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ teamId: string }> }
) {
  try {
    const { teamId } = await params;
    const analyticsTeamId = await resolveAnalyticsTeamId(teamId);
    const team = analyticsTeamId ? await getTeamById(analyticsTeamId) : null;
    if (!team) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 });
    }
    return NextResponse.json(team);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to fetch team';
    console.error('Error fetching team:', error);
    return NextResponse.json({ error: 'Failed to fetch team', message }, { status: 500 });
  }
}
