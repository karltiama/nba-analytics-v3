import { NextResponse } from 'next/server';
import { getAnalyticsTeamInsight } from '@/lib/teams/analytics-product';
import { resolveTeamPageSeason } from '@/lib/teams/team-page-season';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ teamId: string }> }
) {
  try {
    const { teamId } = await params;
    const url = new URL(request.url);
    const { season } = resolveTeamPageSeason({ selectedSeason: url.searchParams.get('season') });
    const stats = await getAnalyticsTeamInsight(teamId, season);
    if (!stats) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 });
    }

    const insights = [];
    const record = `${stats.last5Wins}-${stats.last5Losses}`;
    if (stats.last5Games > 0) {
      const winPct = (stats.last5Wins / stats.last5Games) * 100;
      if (winPct >= 80) {
        insights.push({
          id: 'recent-form-hot',
          type: 'trend' as const,
          title: 'Hot Streak',
          description: `${stats.team.abbreviation} is ${record} in their last ${stats.last5Games} finals.`,
          timestamp: 'Last 5 finals',
          importance: 'high' as const,
        });
      } else if (winPct <= 20) {
        insights.push({
          id: 'recent-form-cold',
          type: 'trend' as const,
          title: 'Cold Streak',
          description: `${stats.team.abbreviation} is ${record} in their last ${stats.last5Games} finals.`,
          timestamp: 'Last 5 finals',
          importance: 'high' as const,
        });
      }
    }

    if (stats.offensiveRatingRank != null && stats.offensiveRating != null) {
      if (stats.offensiveRatingRank <= 5) {
        insights.push({
          id: 'offensive-rating',
          type: 'trend' as const,
          title: 'Elite Offense',
          description: `${stats.team.abbreviation} ranks ${stats.offensiveRatingRank} in offensive rating (${stats.offensiveRating.toFixed(1)}).`,
          timestamp: 'Season ranking',
          importance: 'high' as const,
        });
      } else if (stats.offensiveRatingRank >= 25) {
        insights.push({
          id: 'offensive-rating-low',
          type: 'trend' as const,
          title: 'Struggling Offense',
          description: `${stats.team.abbreviation} ranks ${stats.offensiveRatingRank} in offensive rating (${stats.offensiveRating.toFixed(1)}).`,
          timestamp: 'Season ranking',
          importance: 'medium' as const,
        });
      }
    }

    if (
      stats.defensiveRatingRank != null &&
      stats.defensiveRating != null &&
      stats.defensiveRatingRank <= 5
    ) {
      const allowed =
        stats.avgPointsAgainst != null ? `${stats.avgPointsAgainst.toFixed(1)} points per game` : 'a top defensive rating';
      insights.push({
        id: 'defensive-rating',
        type: 'defense' as const,
        title: 'Elite Defense',
        description: `${stats.team.abbreviation} ranks ${stats.defensiveRatingRank} in defensive rating (${stats.defensiveRating.toFixed(1)}), allowing ${allowed}.`,
        timestamp: 'Season ranking',
        importance: 'high' as const,
      });
    }

    if (stats.fgPct != null && stats.threePct != null && stats.fgPct >= 48 && stats.threePct >= 38) {
      insights.push({
        id: 'shooting-efficiency',
        type: 'trend' as const,
        title: 'Efficient Shooting',
        description: `${stats.team.abbreviation} shoots ${stats.fgPct.toFixed(1)}% on field goals and ${stats.threePct.toFixed(1)}% on threes.`,
        timestamp: 'Season averages',
        importance: 'medium' as const,
      });
    }

    if (stats.avgPointsFor != null && stats.avgPointsAgainst != null) {
      const diff = stats.avgPointsFor - stats.avgPointsAgainst;
      if (diff > 5) {
        insights.push({
          id: 'scoring-differential',
          type: 'general' as const,
          title: 'Positive Differential',
          description: `${stats.team.abbreviation} averages ${diff.toFixed(1)} more points than it allows.`,
          timestamp: 'Season average',
          importance: 'medium' as const,
        });
      } else if (diff < -5) {
        insights.push({
          id: 'scoring-differential-negative',
          type: 'general' as const,
          title: 'Negative Differential',
          description: `${stats.team.abbreviation} averages ${Math.abs(diff).toFixed(1)} fewer points than it allows.`,
          timestamp: 'Season average',
          importance: 'medium' as const,
        });
      }
    }

    if (insights.length === 0) {
      insights.push({
        id: 'general-info',
        type: 'general' as const,
        title: 'Team Overview',
        description: `${stats.team.abbreviation} has ${stats.gamesPlayed} finals in ${season}.`,
        timestamp: 'Season data',
        importance: 'low' as const,
      });
    }

    return NextResponse.json({
      insights,
      meta: {
        teamId: stats.team.team_id,
        teamAbbr: stats.team.abbreviation,
        gamesPlayed: stats.gamesPlayed,
        season,
        source: 'analytics',
        usage: null,
        period_splits: null,
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to fetch insights';
    console.error('Error fetching team insights:', error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
