'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, useEffect } from 'react';
import { queryKeys } from '@/lib/query/keys';
import { betFeedQueryPolicy } from '@/lib/query/policies';
import { fetchJson, QueryHttpError } from '@/lib/query/http';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';

export type BetFeedResponse = {
  date: string;
  posts: unknown[];
  viewer: {
    record: unknown;
    postsLeftToday: number;
    dailyCap: number;
  };
};

export function useBetFeed(dateEt: string) {
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);
  const [userId, setUserId] = useState<string | null>(null);
  const [authResolved, setAuthResolved] = useState(false);
  const queryClient = useQueryClient();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase.auth.getUser();
      if (cancelled) return;
      setUserId(data.user?.id ?? null);
      setAuthResolved(true);
    })();
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') return;
      setUserId(session?.user?.id ?? null);
      setAuthResolved(true);
    });
    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [supabase]);

  const query = useQuery({
    queryKey: userId
      ? queryKeys.betFeed.byDate(userId, dateEt)
      : (['cc', 'bet-feed', 'anonymous', dateEt] as const),
    enabled: authResolved && !!userId,
    queryFn: ({ signal }) =>
      fetchJson<BetFeedResponse>(`/api/betting/feed?date=${encodeURIComponent(dateEt)}`, {
        signal,
        cache: 'no-store',
        credentials: 'same-origin',
      }),
    ...betFeedQueryPolicy,
  });

  const invalidate = () => {
    if (!userId) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.betFeed.byDate(userId, dateEt) });
  };

  const forbidden =
    query.error instanceof QueryHttpError &&
    (query.error.status === 403 || query.error.status === 503);

  return {
    ...query,
    userId,
    authResolved,
    isGuest: authResolved && !userId,
    forbidden,
    invalidate,
  };
}
