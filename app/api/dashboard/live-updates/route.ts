import { NextResponse } from 'next/server';
import { storedOddsFailureLog } from '@/lib/dashboard/stored-odds';
import { LIVE_UPDATES_CACHE_CONTROL, LIVE_UPDATES_DATE } from '@/lib/dashboard/live-updates';
import { loadLiveUpdates } from '@/lib/dashboard/live-updates-db';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': LIVE_UPDATES_CACHE_CONTROL };

/**
 * Injury status changes and DraftKings line moves recorded since midnight ET on one
 * Eastern date, for that date's games. Same read contract as stored-odds: the dashboard
 * page is session-gated, and this is part of the Free dashboard.
 */
export async function GET(request: Request) {
  const date = new URL(request.url).searchParams.get('date') ?? '';
  if (!LIVE_UPDATES_DATE.test(date)) {
    return NextResponse.json({ error: 'invalid_date' }, { status: 400, headers: NO_STORE });
  }
  try {
    const body = await loadLiveUpdates(date, new Date());
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (err) {
    console.error('dashboard live updates query failed', storedOddsFailureLog(err));
    return NextResponse.json({ error: 'live_updates_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
