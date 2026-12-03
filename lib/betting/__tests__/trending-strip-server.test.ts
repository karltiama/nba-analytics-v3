import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/cache', () => ({
  unstable_cache: (fn: () => unknown) => fn,
}));

vi.mock('@/lib/db', () => {
  const client = {
    query: vi.fn(),
    release: vi.fn(),
  };
  return {
    query: vi.fn(),
    queryOne: vi.fn(),
    default: {
      connect: vi.fn(async () => client),
    },
  };
});

vi.mock('@/lib/season', () => ({
  getAnalyticsSeason: () => '2026',
}));

vi.mock('@/lib/games/status-sync-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/games/status-sync-query')>();
  return {
    ...actual,
    etYmd: () => '2026-12-03',
  };
});

const { getTrendingStripThrough, getTrendingPlayersStrip, getTrendingPlayersFromAnalytics } = vi.hoisted(() => ({
  getTrendingStripThrough: vi.fn(),
  getTrendingPlayersStrip: vi.fn(),
  getTrendingPlayersFromAnalytics: vi.fn(),
}));

vi.mock('@/lib/betting/queries', async () => {
  const actual = await vi.importActual<typeof import('@/lib/betting/queries')>('@/lib/betting/queries');
  return {
    ...actual,
    getTrendingStripThrough: (...args: unknown[]) => getTrendingStripThrough(...args),
    getTrendingPlayersStrip: (...args: unknown[]) => getTrendingPlayersStrip(...args),
    getTrendingPlayersFromAnalytics: (...args: unknown[]) => getTrendingPlayersFromAnalytics(...args),
  };
});

import {
  loadCachedInsightsRecentForm,
  loadCachedTrendingStrip,
  TRENDING_STRIP_SERVER_TTL_SECONDS,
} from '@/lib/betting/trending-strip-server';
import { TRENDING_STRIP_CALC_VERSION } from '@/lib/betting/queries';

describe('trending strip server cache helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTrendingStripThrough.mockResolvedValue('2026-12-02');
    getTrendingPlayersStrip.mockResolvedValue([
      {
        player_id: '1',
        full_name: 'Test',
        team_abbr: 'BOS',
        next_opponent_abbr: null,
        nba_player_id: null,
        l5_avg: 20,
        season_avg: 15,
        trend_score: 5,
        trends: { pts: 5, reb: 0, ast: 0, threePM: 0, pra: 0 },
      },
    ]);
    getTrendingPlayersFromAnalytics.mockResolvedValue([]);
  });

  it('exposes a 300s TTL and calc version on strip payloads', async () => {
    expect(TRENDING_STRIP_SERVER_TTL_SECONDS).toBe(300);
    const { payload, cacheStatus, stages } = await loadCachedTrendingStrip({
      stat: 'pts',
      limit: 15,
      bypassCache: true,
    });
    expect(payload.calcVersion).toBe(TRENDING_STRIP_CALC_VERSION);
    expect(payload.calcVersion).toContain('eligible-first');
    expect(payload.stale).toBe(false);
    expect(payload.players).toHaveLength(1);
    expect(cacheStatus).toBe('BYPASS');
    expect(stages.acquireMs).toBeGreaterThanOrEqual(0);
    expect(stages.throughMs).toBeGreaterThanOrEqual(0);
    expect(stages.stripSqlMs).toBeGreaterThanOrEqual(0);
    expect(getTrendingPlayersStrip).toHaveBeenCalledWith('pts', 15, expect.any(String));
  });

  it('does not call strip SQL when through-date is stale', async () => {
    getTrendingStripThrough.mockResolvedValue('2026-06-01');
    const { payload } = await loadCachedTrendingStrip({
      stat: 'pts',
      limit: 15,
      bypassCache: true,
      now: new Date('2026-12-03T16:00:00Z'),
    });
    expect(payload.stale).toBe(true);
    expect(payload.players).toEqual([]);
    expect(getTrendingPlayersStrip).not.toHaveBeenCalled();
  });

  it('bounds limit and preserves insights abs-ranking path separately', async () => {
    await loadCachedTrendingStrip({ stat: 'ast', limit: 99, bypassCache: true });
    expect(getTrendingPlayersStrip).toHaveBeenCalledWith('ast', 30, expect.any(String));

    getTrendingStripThrough.mockResolvedValue('2026-12-02');
    const insights = await loadCachedInsightsRecentForm({ limit: 5, bypassCache: true });
    expect(insights.stale).toBe(false);
    expect(getTrendingPlayersFromAnalytics).toHaveBeenCalledWith(5);
  });
});
