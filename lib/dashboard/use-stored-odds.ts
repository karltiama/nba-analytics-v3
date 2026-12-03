'use client';

import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import { storedOddsQueryPolicy } from '@/lib/query/policies';
import { storedOddsMapFromResponse, type StoredOddsPatch } from '@/lib/dashboard/stored-odds';
import { STORED_ODDS_MIN_REFRESH_MS } from '@/lib/dashboard/stored-odds-refresh';

/**
 * Stored odds overlay for the current slate.
 * Does not extend market actionability — callers still apply quote age from payload.
 */
export function useStoredOdds(input: {
  dateEt: string;
  slateKey: string;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: queryKeys.storedOdds.byDate(input.dateEt, input.slateKey || 'none'),
    enabled: input.enabled,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/dashboard/stored-odds?date=${encodeURIComponent(input.dateEt)}`,
        { signal, cache: 'no-store', credentials: 'include' }
      );
      const body: unknown = await res.json().catch(() => null);
      return storedOddsMapFromResponse(res.ok, body);
    },
    ...storedOddsQueryPolicy,
    refetchInterval: input.enabled ? Math.max(STORED_ODDS_MIN_REFRESH_MS, 120_000) : false,
  });
}
