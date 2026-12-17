import { NextRequest, NextResponse } from 'next/server';
import { requireBettingAuth } from '@/lib/auth/require-betting-auth';
import { isIngestionFrozen } from '@/lib/betting/ai-briefing-eligibility';
import {
  getPlayerPropsForExplorer,
  PROPS_EXPLORER_MAX_LIMIT,
} from '@/lib/betting/props-explorer-serving';
import { etCalendarDate } from '@/lib/betting/props-market-context';
import { configuredRestorationStore } from '@/lib/historical/props-restoration-product';
import { websiteCurrentBoardStore } from '@/lib/props/s3-current-board/website-store';

export const runtime = 'nodejs';

/** Guest responses: same body for everyone with the same query, so the edge can share it. */
const PROPS_EXPLORER_GUEST_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=60';

function noStore(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * GET /api/betting/props-explorer
 *
 * Paginated props for a date or game_id.
 * Live/current dates read the current board.
 * Historical s3_historical dates read the configured restoration store.
 * Public for browsing (Free tier). The body holds no user data. Signed-in
 * responses stay no-store; guest responses get a short edge cache so anonymous
 * traffic cannot drive the live-path compute once per request.
 */
export async function GET(request: NextRequest) {
  const gate = await requireBettingAuth(request);
  const guest = !gate.ok;
  try {
    const sp = request.nextUrl.searchParams;
    let limit = parseInt(sp.get('limit') || '100', 10);
    let offset = parseInt(sp.get('offset') || '0', 10);
    if (Number.isNaN(limit)) limit = 100;
    if (Number.isNaN(offset)) offset = 0;
    limit = Math.min(Math.max(limit, 1), PROPS_EXPLORER_MAX_LIMIT);
    offset = Math.max(offset, 0);

    const dateEt = sp.get('date')?.trim() || etCalendarDate();
    const minEvParam = sp.get('min_ev');
    const minEv =
      minEvParam != null && minEvParam !== '' && !Number.isNaN(parseFloat(minEvParam))
        ? parseFloat(minEvParam)
        : null;

    const store = websiteCurrentBoardStore();
    const restorationStore = configuredRestorationStore();
    const result = await getPlayerPropsForExplorer({
      dateEt,
      gameId: sp.get('game_id')?.trim() ?? '',
      playerName: sp.get('player_name')?.trim() ?? '',
      propType: sp.get('prop_type')?.trim() ?? '',
      side: sp.get('side') || 'all',
      sportsbook: sp.get('sportsbook')?.trim() ?? '',
      marketType: sp.get('market_type') || 'over_under',
      sort: sp.get('sort') || 'snapshot_at',
      dirAsc: sp.get('dir') === 'asc',
      limit,
      offset,
      minEv,
      arbOnly: sp.get('arb') === '1',
      ...(store ? { store } : {}),
      restorationStore,
    });

    const respond = (body: unknown) => {
      const res = noStore(body);
      if (guest) res.headers.set('Cache-Control', PROPS_EXPLORER_GUEST_CACHE_CONTROL);
      return res;
    };
    return respond({
      rows: result.rows,
      limit,
      offset,
      meta: {
        totalMatching: result.totalMatching,
        evSelectedTrack: result.evSelectedTrack,
        calibrationVersion: result.calibrationVersion,
        computedAt: new Date().toISOString(),
        evFetchCap: result.evFetchCap,
        sort: result.sort,
        dir: sp.get('dir') === 'asc' ? 'asc' : 'desc',
        ingestionFrozen: isIngestionFrozen(),
        marketContext: result.marketContext,
        sourceTable: result.sourceTable,
        lineLabel: result.lineLabel,
        dateEt: result.dateEt,
        selectedGame: result.selectedGame,
        priceScope: result.priceScope,
        ...(result.unavailableGames ? { unavailableGames: result.unavailableGames } : {}),
        ...(result.historicalProvenance ? { historicalProvenance: result.historicalProvenance } : {}),
        ...(result.archiveRequests ? { archiveRequests: result.archiveRequests } : {}),
      },
    });
  } catch (error: unknown) {
    console.error('props-explorer:', error);
    return noStore(
      {
        error: 'Failed to fetch props explorer',
        message: error instanceof Error ? error.message : 'Unknown error',
      },
      500,
    );
  }
}
