'use client';

import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import { insightsQueryPolicy } from '@/lib/query/policies';
import { fetchJson, QueryHttpError } from '@/lib/query/http';
import { getAnalyticsSeason } from '@/lib/season';
import type { Insight } from '@/components/betting/AIInsightPanel';

export type InsightsResponse = {
  insights: Insight[];
  widgets: unknown[];
};

export function useBettingInsights() {
  const season = getAnalyticsSeason();
  return useQuery({
    queryKey: queryKeys.insights.recent(season),
    queryFn: async ({ signal }) => {
      try {
        return await fetchJson<InsightsResponse>('/api/betting/insights', {
          signal,
          cache: 'no-store',
        });
      } catch (err) {
        if (err instanceof QueryHttpError && err.status === 401) throw err;
        throw err;
      }
    },
    ...insightsQueryPolicy,
  });
}

export function isInsightsUnauthorized(error: unknown): boolean {
  return error instanceof QueryHttpError && error.status === 401;
}
