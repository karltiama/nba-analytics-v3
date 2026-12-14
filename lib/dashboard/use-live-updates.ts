'use client';

import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import { storedOddsQueryPolicy } from '@/lib/query/policies';
import { liveUpdatesFromResponse } from '@/lib/dashboard/live-updates';

/** Injury changes and line moves for one Eastern date. Refreshes every two minutes. */
export function useLiveUpdates(input: { dateEt: string; enabled: boolean }) {
  return useQuery({
    queryKey: queryKeys.liveUpdates.byDate(input.dateEt),
    enabled: input.enabled,
    queryFn: async ({ signal }) => {
      const res = await fetch(`/api/dashboard/live-updates?date=${encodeURIComponent(input.dateEt)}`, {
        signal,
        cache: 'no-store',
        credentials: 'include',
      });
      const body: unknown = await res.json().catch(() => null);
      const parsed = liveUpdatesFromResponse(res.ok, body);
      if (!parsed) throw new Error('live_updates_unavailable');
      return parsed;
    },
    ...storedOddsQueryPolicy,
    refetchInterval: input.enabled ? 120_000 : false,
  });
}
