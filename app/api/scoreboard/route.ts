import { NextRequest, NextResponse } from 'next/server';
import pool from '@/lib/db';
import {
  loadAnalyticsRecordsBeforeDate,
  loadConfirmedFinalsForDate,
  loadCountingLinesForDate,
} from '@/lib/scoreboard/analytics-final-serving';
import { serveScoreboard } from '@/lib/scoreboard/serve';
import { createPgScoreboardStore } from '@/lib/scoreboard/store';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const result = await serveScoreboard({
    env: process.env,
    params: request.nextUrl.searchParams,
    now: new Date(),
    store: () => createPgScoreboardStore(pool),
    loadConfirmedFinals: (date) => loadConfirmedFinalsForDate(pool, date),
    loadAnalyticsRecords: (date) => loadAnalyticsRecordsBeforeDate(pool, date),
    loadCountingLines: (date) => loadCountingLinesForDate(pool, date),
  });
  return NextResponse.json(result.body, { status: result.status, headers: result.headers });
}
