import { NextRequest, NextResponse } from 'next/server';
import { requireBettingAuth } from '@/lib/auth/require-betting-auth';
import type { TrendingStat } from '@/lib/betting/queries';
import { loadCachedTrendingStrip } from '@/lib/betting/trending-strip-server';

const VALID_STATS = new Set<TrendingStat>(['pts', 'reb', 'ast', '3pm', 'pra']);

/**
 * GET /api/betting/players/trending-strip
 *
 * Returns compact trending player data for the horizontal strip.
 * Auth required (private betting API). League-wide payload may be shared
 * via server cache after authentication — never caches the HTTP response
 * as a public CDN entry.
 *
 * Query params:
 *   - stat:  'pts' | 'reb' | 'ast' | '3pm' | 'pra' (default 'pts')
 *   - limit: number (default 15, max 30)
 *
 * Response: { players, stat, through, stale, calcVersion }.
 * Server-Timing: auth, strip (compute/lookup), cache;desc="HIT|MISS|BYPASS"
 */
export async function GET(request: NextRequest) {
  const authStarted = performance.now();
  const gate = await requireBettingAuth(request);
  const authMs = Math.round(performance.now() - authStarted);
  if (!gate.ok) return gate.response;

  try {
    const params = request.nextUrl.searchParams;
    const rawStat = params.get('stat') || 'pts';
    const stat: TrendingStat = VALID_STATS.has(rawStat as TrendingStat)
      ? (rawStat as TrendingStat)
      : 'pts';
    const limit = Math.min(Math.max(parseInt(params.get('limit') || '15', 10) || 15, 1), 30);

    const stripStarted = performance.now();
    const { payload, computeMs, cacheStatus, stages } = await loadCachedTrendingStrip({
      stat,
      limit,
    });
    const stripWallMs = Math.round(performance.now() - stripStarted);

    const response = NextResponse.json({
      players: payload.players,
      stat: payload.stat,
      through: payload.through,
      stale: payload.stale,
      calcVersion: payload.calcVersion,
    });
    response.headers.set(
      'Server-Timing',
      [
        `auth;dur=${authMs}`,
        `strip;dur=${stripWallMs}`,
        `compute;dur=${computeMs}`,
        `acquire;dur=${stages.acquireMs}`,
        `through;dur=${stages.throughMs}`,
        `sql;dur=${stages.stripSqlMs}`,
        `cache;desc="${cacheStatus}"`,
      ].join(', ')
    );
    response.headers.set('X-CC-Strip-Cache', cacheStatus);
    // Private: authenticated route; allow brief browser heuristic only — clients use TanStack.
    response.headers.set('Cache-Control', 'private, no-store');
    return gate.withAuthCookies(response);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to fetch trending strip';
    console.error('Error fetching trending strip:', error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
