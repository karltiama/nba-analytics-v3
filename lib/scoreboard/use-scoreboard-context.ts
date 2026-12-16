'use client';

import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import { scoreboardContextQueryPolicy } from '@/lib/query/policies';
import {
  CARD_CONTEXT_REFRESH_MS,
  cardContextApiUrl,
  cardContextPollDelayMs,
  readCardContextPayload,
  type PregameCardContext,
} from '@/lib/scoreboard/card-context/client';

export function useScoreboardContext(
  dateEt: string,
  games: Array<{ lifecycle?: string | null }> | null | undefined,
  enabled: boolean,
  /** The slate is still loading for a date that can have games to come, so ask alongside it. */
  slatePending = false
) {
  const shouldPoll = cardContextPollDelayMs(games) != null;
  return useQuery({
    queryKey: queryKeys.scoreboardContext.byDate(dateEt),
    enabled: enabled && (shouldPoll || slatePending),
    queryFn: async ({ signal }) => {
      const res = await fetch(cardContextApiUrl(dateEt), {
        signal,
        credentials: 'include',
        cache: 'no-store',
      });
      if (res.status === 401 || res.status === 503 || !res.ok) {
        return null as Record<string, PregameCardContext> | null;
      }
      const body: unknown = await res.json().catch(() => null);
      return readCardContextPayload(body);
    },
    ...scoreboardContextQueryPolicy,
    refetchInterval: shouldPoll ? CARD_CONTEXT_REFRESH_MS : false,
  });
}
