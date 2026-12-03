/**
 * Shared server-side Recent Form strip computation + cache.
 * Auth stays outside this module — callers must gate before invoking.
 */
import { unstable_cache } from 'next/cache';
import { getAnalyticsSeason } from '@/lib/season';
import { etYmd } from '@/lib/games/status-sync-query';
import {
  TRENDING_STRIP_CALC_VERSION,
  getTrendingPlayersFromAnalytics,
  getTrendingPlayersStrip,
  getTrendingStripThrough,
  type TrendingPlayer,
  type TrendingStat,
  type TrendingStripPlayer,
} from '@/lib/betting/queries';
import {
  TRENDING_STRIP_MAX_AGE_DAYS,
  trendingStripFreshness,
} from '@/lib/betting/trending-strip-freshness';
import pool from '@/lib/db';
import { databaseSession } from '@/lib/db/session-context';

export const TRENDING_STRIP_SERVER_TTL_SECONDS = 300;

export type TrendingStripPayload = {
  players: TrendingStripPlayer[];
  stat: TrendingStat;
  through: string | null;
  stale: boolean;
  calcVersion: string;
  season: string;
};

export type TrendingStripStageTimings = {
  /** Time waiting for a pool connection before SQL (MISS only). */
  acquireMs: number;
  throughMs: number;
  stripSqlMs: number;
  totalComputeMs: number;
};

export type TrendingStripLoadResult = {
  payload: TrendingStripPayload;
  /** wall ms for the cached function body (miss) or lookup */
  computeMs: number;
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
  stages: TrendingStripStageTimings;
};

function normalizeStat(stat: TrendingStat): TrendingStat {
  return stat;
}

function normalizeLimit(limit: number): number {
  return Math.min(Math.max(Math.trunc(limit) || 15, 1), 30);
}

async function computeTrendingStripPayload(
  season: string,
  stat: TrendingStat,
  limit: number,
  asOfEt: string
): Promise<{ payload: TrendingStripPayload; stages: TrendingStripStageTimings }> {
  void asOfEt;
  const totalStarted = performance.now();
  const acquireStarted = performance.now();
  const client = await pool.connect();
  const acquireMs = Math.round(performance.now() - acquireStarted);
  try {
    return await databaseSession.run(client, async () => {
      const throughStarted = performance.now();
      const through = await getTrendingStripThrough();
      const throughMs = Math.round(performance.now() - throughStarted);
      const freshness = trendingStripFreshness(through, new Date());
      const stripStarted = performance.now();
      const players = freshness.stale
        ? []
        : await getTrendingPlayersStrip(stat, limit, freshness.cutoff);
      const stripSqlMs = Math.round(performance.now() - stripStarted);
      return {
        payload: {
          players,
          stat,
          through: freshness.through,
          stale: freshness.stale,
          calcVersion: TRENDING_STRIP_CALC_VERSION,
          season,
        },
        stages: {
          acquireMs,
          throughMs,
          stripSqlMs,
          totalComputeMs: Math.round(performance.now() - totalStarted),
        },
      };
    });
  } finally {
    client.release();
  }
}

/**
 * League-wide strip payload after auth. Shared across users.
 * Key cardinality is bounded: season × 5 stats × limits 1–30 × ET day × calc version.
 */
export async function loadCachedTrendingStrip(input: {
  stat: TrendingStat;
  limit: number;
  now?: Date;
  /** Test seam — skip Next cache. */
  bypassCache?: boolean;
}): Promise<TrendingStripLoadResult> {
  const stat = normalizeStat(input.stat);
  const limit = normalizeLimit(input.limit);
  const now = input.now ?? new Date();
  const season = getAnalyticsSeason();
  const asOfEt = etYmd(now);
  const emptyStages: TrendingStripStageTimings = {
    acquireMs: 0,
    throughMs: 0,
    stripSqlMs: 0,
    totalComputeMs: 0,
  };

  if (input.bypassCache) {
    const started = performance.now();
    const { payload, stages } = await computeTrendingStripPayload(season, stat, limit, asOfEt);
    return {
      payload,
      computeMs: Math.round(performance.now() - started),
      cacheStatus: 'BYPASS',
      stages,
    };
  }

  const started = performance.now();
  let computeMs = 0;
  let stages = emptyStages;
  const cached = unstable_cache(
    async () => {
      const innerStarted = performance.now();
      const computed = await computeTrendingStripPayload(season, stat, limit, asOfEt);
      computeMs = Math.round(performance.now() - innerStarted);
      stages = computed.stages;
      return computed.payload;
    },
    [
      'trending-strip',
      TRENDING_STRIP_CALC_VERSION,
      season,
      stat,
      String(limit),
      asOfEt,
      String(TRENDING_STRIP_MAX_AGE_DAYS),
    ],
    { revalidate: TRENDING_STRIP_SERVER_TTL_SECONDS }
  );

  const payload = await cached();
  const wallMs = Math.round(performance.now() - started);
  const status: 'HIT' | 'MISS' = computeMs > 0 ? 'MISS' : 'HIT';

  return {
    payload,
    computeMs: computeMs || wallMs,
    cacheStatus: status,
    stages: status === 'MISS' ? stages : emptyStages,
  };
}

export type InsightsRecentFormPayload = {
  through: string | null;
  stale: boolean;
  /** Abs-% points trend leaders (includes down); not the strip's upward-only ranking. */
  players: TrendingPlayer[];
  calcVersion: string;
};

/**
 * Context Signals / insights recent-form tile.
 * Shares through-date + participation semantics with the strip, but keeps its
 * own abs-% ranking (not interchangeable with the strip top-15).
 */
export async function loadCachedInsightsRecentForm(input?: {
  limit?: number;
  now?: Date;
  bypassCache?: boolean;
}): Promise<InsightsRecentFormPayload> {
  const limit = Math.min(Math.max(Math.trunc(input?.limit ?? 5) || 5, 1), 30);
  const now = input?.now ?? new Date();
  const season = getAnalyticsSeason();
  const asOfEt = etYmd(now);

  const compute = async (): Promise<InsightsRecentFormPayload> => {
    const through = await getTrendingStripThrough();
    const freshness = trendingStripFreshness(through, now);
    const players = freshness.stale ? [] : await getTrendingPlayersFromAnalytics(limit);
    return {
      through: freshness.through,
      stale: freshness.stale,
      players,
      calcVersion: TRENDING_STRIP_CALC_VERSION,
    };
  };

  if (input?.bypassCache) {
    return compute();
  }

  return unstable_cache(
    compute,
    [
      'insights-recent-form',
      TRENDING_STRIP_CALC_VERSION,
      season,
      String(limit),
      asOfEt,
      String(TRENDING_STRIP_MAX_AGE_DAYS),
    ],
    { revalidate: TRENDING_STRIP_SERVER_TTL_SECONDS }
  )();
}
