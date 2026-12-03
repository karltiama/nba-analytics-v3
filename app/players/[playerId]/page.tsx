import { PlayerHeader } from './components/PlayerHeader';
import { PlayerSeasonStats } from './components/PlayerSeasonStats';
import { PlayerRecentForm } from './components/PlayerRecentForm';
import { PlayerGameLogs } from './components/PlayerGameLogs';
import { PlayerAdvancedStats } from './components/PlayerAdvancedStats';
import {
  getBBRefPlayerInfo,
  getBBRefPlayerSeasonStats,
  getBBRefPlayerPaceAdjustedStats,
  getBBRefPlayerUsageRate,
  getBBRefPlayerGames,
} from '@/lib/players/bbref-queries';
import { getAnalyticsRecentForm, resolveAnalyticsPlayerId } from '@/lib/players/analytics-queries';
import { resolveTeamPageSeason } from '@/lib/teams/team-page-season';
import Link from 'next/link';

async function getPlayerStats(playerId: string, season: string) {
  const [seasonStats, paceAdjusted, usageRate] = await Promise.all([
    getBBRefPlayerSeasonStats(playerId, season),
    getBBRefPlayerPaceAdjustedStats(playerId, season),
    getBBRefPlayerUsageRate(playerId, season),
  ]);

  return {
    season_stats: seasonStats,
    pace_adjusted: paceAdjusted,
    usage_rate: usageRate,
  };
}


export default async function PlayerPage({
  params,
  searchParams,
}: {
  params: Promise<{ playerId: string }>;
  searchParams: Promise<{ season?: string }>;
}) {
  const { playerId } = await params;
  const { season: seasonParam } = await searchParams;
  const { season, seasonLabel } = resolveTeamPageSeason({ selectedSeason: seasonParam });

  const analyticsPlayerId = await resolveAnalyticsPlayerId(playerId);
  const [player, statsData, gamesData, recentForm] = await Promise.all([
    getBBRefPlayerInfo(playerId),
    getPlayerStats(playerId, season),
    getBBRefPlayerGames(playerId, season, 20),
    analyticsPlayerId ? getAnalyticsRecentForm(analyticsPlayerId, season) : Promise.resolve(null),
  ]);

  if (!player) {
    return (
      <div className="min-h-screen bg-zinc-50 dark:bg-black p-8">
        <div className="max-w-7xl mx-auto">
          <h1 className="text-2xl font-bold mb-4">Player not found</h1>
          <Link href="/" className="text-blue-600 dark:text-blue-400 hover:underline">
            &larr; Home
          </Link>
        </div>
      </div>
    );
  }

  const { season_stats, pace_adjusted, usage_rate } = statsData;
  const { games } = gamesData;

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black p-8">
      <div className="max-w-7xl mx-auto space-y-6">
        <PlayerHeader player={player} seasonLabel={seasonLabel} sourceLabel="BBRef" />
        <PlayerSeasonStats seasonStats={season_stats} seasonLabel={seasonLabel} />
        <PlayerAdvancedStats 
          seasonStats={season_stats}
          paceAdjusted={pace_adjusted}
          usageRate={usage_rate}
        />
        <PlayerRecentForm recentForm={recentForm ?? {}} seasonLabel={seasonLabel} />
        <PlayerGameLogs games={games} seasonLabel={seasonLabel} />
      </div>
    </div>
  );
}
