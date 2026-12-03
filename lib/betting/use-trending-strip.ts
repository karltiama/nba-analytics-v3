'use client';

import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import { recentFormQueryPolicy } from '@/lib/query/policies';
import { fetchJson, QueryHttpError } from '@/lib/query/http';
import type { TrendingStat } from '@/lib/betting/queries';
import { getAnalyticsSeason } from '@/lib/season';
import { etYmd } from '@/lib/games/status-sync-query';

export type TrendingStripPlayerDto = {
  player_id: string;
  full_name: string;
  team_abbr: string;
  next_opponent_abbr: string | null;
  nba_player_id?: string | null;
  l5_avg: number;
  season_avg: number;
  trend_score: number;
  trends: {
    pts: number;
    reb: number;
    ast: number;
    threePM: number;
    pra: number;
  };
};

export type TrendingStripResponse = {
  players: TrendingStripPlayerDto[];
  stat: TrendingStat;
  through: string | null;
  stale: boolean;
  calcVersion?: string;
};

export function useTrendingStrip(stat: TrendingStat, limit = 15) {
  const season = getAnalyticsSeason();
  const asOfEt = etYmd(new Date());
  return useQuery({
    queryKey: queryKeys.recentForm.strip(stat, limit, season, asOfEt),
    queryFn: ({ signal }) =>
      fetchJson<TrendingStripResponse>(
        `/api/betting/players/trending-strip?stat=${encodeURIComponent(stat)}&limit=${limit}`,
        { signal, cache: 'no-store' }
      ),
    ...recentFormQueryPolicy,
  });
}

export function isTrendingStripUnauthorized(error: unknown): boolean {
  return error instanceof QueryHttpError && error.status === 401;
}
