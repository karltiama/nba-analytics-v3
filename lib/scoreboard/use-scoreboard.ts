'use client';

import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import { scoreboardQueryPolicy } from '@/lib/query/policies';
import { QueryHttpError } from '@/lib/query/http';
import {
  interpretScoreboardPayload,
  scoreboardApiUrl,
  scoreboardPollDelayMs,
  type ScoreboardFetchOutcome,
} from '@/lib/scoreboard/client';

export type ScoreboardQueryData = Extract<ScoreboardFetchOutcome, { status: 'ready' | 'disabled' }>;

async function fetchScoreboard(date: string, signal: AbortSignal): Promise<ScoreboardQueryData> {
  const res = await fetch(scoreboardApiUrl(date), { signal, credentials: 'include', cache: 'no-store' });
  const body: unknown = await res.json().catch(() => null);
  const outcome = interpretScoreboardPayload(res.status, body);
  if (outcome.status === 'ready' || outcome.status === 'disabled') return outcome;
  throw new QueryHttpError(outcome.message || 'Scoreboard unavailable', res.status || 500, body);
}

/**
 * Dashboard scoreboard for one ET slate date.
 * Refetch interval follows live / pre-tip lifecycle; finals stop polling.
 */
export function useScoreboard(dateEt: string) {
  return useQuery({
    queryKey: queryKeys.scoreboard.byDate(dateEt),
    queryFn: ({ signal }) => fetchScoreboard(dateEt, signal),
    ...scoreboardQueryPolicy,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data || data.status !== 'ready') return false;
      return scoreboardPollDelayMs(data.response.games) ?? false;
    },
  });
}
