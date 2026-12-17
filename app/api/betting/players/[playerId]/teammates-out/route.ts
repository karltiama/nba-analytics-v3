import { NextRequest, NextResponse } from 'next/server';
import { requireBettingAuth } from '@/lib/auth/require-betting-auth';
import { withGuestReadCache } from '@/lib/auth/guest-read';
import { resolveAnalyticsPlayerId } from '@/lib/players/analytics-queries';
import { loadTeammatesOut } from '@/lib/betting/teammates-out';

/**
 * GET /api/betting/players/[playerId]/teammates-out?gameId=...
 * Regular teammates listed out for this game, with the player's with/without split.
 * Public read (guests browsing Props Explorer); see lib/auth/guest-read.ts.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ playerId: string }> }) {
  const gate = await requireBettingAuth(request);
  // Guests may read this (Props Explorer browsing is public). See lib/auth/guest-read.ts.
  const guest = !gate.ok;

  const { playerId } = await params;
  const gameId = request.nextUrl.searchParams.get('gameId')?.trim() ?? '';
  if (!playerId?.trim() || !/^\d+$/.test(gameId)) {
    return NextResponse.json({ error: 'playerId and a numeric gameId are required' }, { status: 400 });
  }
  try {
    const resolved = await resolveAnalyticsPlayerId(playerId.trim());
    if (!resolved) return NextResponse.json({ error: 'Player not found' }, { status: 404 });
    return withGuestReadCache(NextResponse.json(await loadTeammatesOut({ playerId: resolved, gameId })), guest);
  } catch (error) {
    console.error('teammates-out:', error);
    return NextResponse.json({ error: 'Failed to load teammates out' }, { status: 500 });
  }
}
