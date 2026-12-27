/**
 * Intentionally public (like /api/scoreboard/context): the list is the same for every visitor and
 * holds no user data. Edge-cached so anonymous traffic does not add database or S3 load.
 */
import { unstable_cache } from 'next/cache';
import { NextResponse, type NextRequest } from 'next/server';
import { createBoardDigestLoader } from '@/lib/props/board-digest';
import { websiteCurrentBoardStore } from '@/lib/props/s3-current-board/website-store';
import { loadPropStreaks, type Sql, type StreakLines } from '@/lib/props/streaks/load';
import { mainMarketLines } from '@/lib/props/streaks/streaks';

export const dynamic = 'force-dynamic';

const CACHE_CONTROL = 'public, s-maxage=120, stale-while-revalidate=600';
const YMD = /^\d{4}-\d{2}-\d{2}$/;

const loadLines = createBoardDigestLoader<StreakLines>(
  () => websiteCurrentBoardStore(),
  { version: 'v1', digest: (board) => ({ observedAt: board.observedAt, lines: mainMarketLines(board.rows) }) },
  // Each key names one published board, so a day is only cleanup.
  (key, compute) => unstable_cache(compute, ['streak-lines', ...key], { revalidate: 86_400 })()
);

const query: Sql = async (text, params) => {
  const { default: pool } = await import('@/lib/db');
  return (await pool.query(text, params)).rows as Record<string, unknown>[];
};

/**
 * A game's season logs are the one large read here. They change when last night's box scores land.
 * The cache refuses values over 2 MB, which one game's players stay well under.
 */
const logsQuery: Sql = (text, params) =>
  unstable_cache(() => query(text, params), ['streak-logs', 'v1', JSON.stringify(params)], { revalidate: 1_800 })();

function etDate(at: Date): string {
  return at.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

export async function GET(request: NextRequest) {
  const now = new Date();
  const today = etDate(now);
  const date = request.nextUrl.searchParams.get('date') ?? today;
  const tomorrow = new Date(Date.parse(`${today}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  // Past slates have no live lines, and an open range would let anyone fill the cache.
  if (!YMD.test(date) || (date !== today && date !== tomorrow)) {
    return NextResponse.json({ error: 'invalid_date' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  try {
    const result = await loadPropStreaks({
      date,
      now,
      query,
      logsQuery,
      loadLines: (gameId) => loadLines(gameId, now),
      env: process.env,
    });
    return NextResponse.json({ date, ...result }, { headers: { 'Cache-Control': CACHE_CONTROL } });
  } catch (error) {
    console.error('prop streaks:', error);
    return NextResponse.json({ error: 'streaks_unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
