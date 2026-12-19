/**
 * Intentionally public (like /api/scoreboard). The pregame stories are the same
 * for every visitor and hold no user data, so logged-out visitors on /tonight and
 * the landing page can read them. Responses are edge-cached (see
 * CARD_CONTEXT_CACHE_CONTROL) so anonymous traffic does not add database load.
 */
import { unstable_cache } from 'next/cache';
import { NextResponse, type NextRequest } from 'next/server';
import { serveCardContext } from '@/lib/scoreboard/card-context/serve';
import { createPgScoreboardStore } from '@/lib/scoreboard/store';
import { createCardPropLinesLoader } from '@/lib/props/card-prop-lines';
import { websiteCurrentBoardStore } from '@/lib/props/s3-current-board/website-store';

export const dynamic = 'force-dynamic';

const cardPropLines = createCardPropLinesLoader(
  () => websiteCurrentBoardStore(),
  // Shared by every server instance. Each key names one published board, so a day is only cleanup.
  (key, compute) => unstable_cache(compute, ['card-prop-lines', ...key], { revalidate: 86_400 })()
);

export async function GET(request: NextRequest) {
  const now = new Date();
  const result = await serveCardContext({
    env: process.env,
    params: request.nextUrl.searchParams,
    now,
    loadGames: async (date) => {
      const { default: pool } = await import('@/lib/db');
      return createPgScoreboardStore(pool).loadGamesForDate(date);
    },
    query: async (text, params) => {
      const { default: pool } = await import('@/lib/db');
      const queried = await pool.query(text, params);
      return queried.rows as Record<string, unknown>[];
    },
    loadPropLines: async (gameId) => cardPropLines(gameId, now),
  });

  return NextResponse.json(result.body, { status: result.status, headers: result.headers });
}
