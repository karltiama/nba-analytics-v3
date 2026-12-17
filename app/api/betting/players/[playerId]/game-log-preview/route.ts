import { NextRequest, NextResponse } from 'next/server';
import { requireBettingAuth } from '@/lib/auth/require-betting-auth';
import { withGuestReadCache } from '@/lib/auth/guest-read';
import {
  resolveAnalyticsPlayerId,
  getAnalyticsPlayerInfo,
  getAnalyticsPlayerSeasonStats,
  getAnalyticsPlayerGames,
} from '@/lib/players/analytics-queries';
import type { GameLog, PlayerProfile, SeasonAverages } from '@/lib/players/types';
import { getAnalyticsSeason } from '@/lib/season';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 40;

/**
 * GET /api/betting/players/[playerId]/game-log-preview
 * Recent games + season averages for Props Explorer sidebar (client fetch).
 * Public read (guests browsing Props Explorer); see lib/auth/guest-read.ts.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ playerId: string }> }
) {
  const gate = await requireBettingAuth(request);
  // Guests may read this (Props Explorer browsing is public). See lib/auth/guest-read.ts.
  const guest = !gate.ok;

  try {
    const { playerId } = await params;
    if (!playerId?.trim()) {
      return NextResponse.json({ error: 'Missing playerId' }, { status: 400 });
    }

    const sp = request.nextUrl.searchParams;
    const season = sp.get('season')?.trim() || getAnalyticsSeason();
    let limit = parseInt(sp.get('limit') || String(DEFAULT_LIMIT), 10);
    if (Number.isNaN(limit)) limit = DEFAULT_LIMIT;
    limit = Math.min(Math.max(limit, 1), MAX_LIMIT);

    const resolvedId = await resolveAnalyticsPlayerId(playerId.trim());
    if (!resolvedId) {
      return NextResponse.json({ error: 'Player not found' }, { status: 404 });
    }

    const [player, seasonAverages, gamesData] = await Promise.all([
      getAnalyticsPlayerInfo(resolvedId),
      getAnalyticsPlayerSeasonStats(resolvedId, season),
      getAnalyticsPlayerGames(resolvedId, season, limit),
    ]);

    if (!player) {
      return NextResponse.json({ error: 'Player not found' }, { status: 404 });
    }

    return withGuestReadCache(NextResponse.json({
      player: player as PlayerProfile,
      seasonAverages: seasonAverages as SeasonAverages,
      games: (gamesData.games ?? []) as GameLog[],
      resolvedPlayerId: resolvedId,
    }), guest);
  } catch (error: unknown) {
    console.error('game-log-preview:', error);
    return NextResponse.json(
      {
        error: 'Failed to load preview',
        message: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
