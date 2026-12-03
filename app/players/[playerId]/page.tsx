import { PlayerHeader } from './components/PlayerHeader';
import { PlayerSeasonStats } from './components/PlayerSeasonStats';
import { PlayerRecentForm } from './components/PlayerRecentForm';
import { PlayerGameLogs } from './components/PlayerGameLogs';
import {
  getAnalyticsPlayerGames,
  getAnalyticsPlayerInfo,
  getAnalyticsPlayerSeasonStats,
  getAnalyticsRecentForm,
  resolveAnalyticsPlayerId,
} from '@/lib/players/analytics-queries';
import { resolveTeamPageSeason } from '@/lib/teams/team-page-season';
import Link from 'next/link';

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
  if (!analyticsPlayerId) {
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

  const [player, seasonStats, gamesData, recentForm] = await Promise.all([
    getAnalyticsPlayerInfo(analyticsPlayerId),
    getAnalyticsPlayerSeasonStats(analyticsPlayerId, season),
    getAnalyticsPlayerGames(analyticsPlayerId, season, 20),
    getAnalyticsRecentForm(analyticsPlayerId, season),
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

  const games = (gamesData.games ?? []).map((game) => ({ ...game, status: 'Final' }));

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black p-8">
      <div className="max-w-7xl mx-auto space-y-6">
        <PlayerHeader player={player} seasonLabel={seasonLabel} sourceLabel="Current season logs" />
        <PlayerSeasonStats seasonStats={seasonStats} seasonLabel={seasonLabel} />
        <PlayerRecentForm recentForm={recentForm} seasonLabel={seasonLabel} />
        <PlayerGameLogs games={games} seasonLabel={seasonLabel} />
      </div>
    </div>
  );
}
