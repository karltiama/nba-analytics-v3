'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { PROFILE_UPDATED_EVENT } from '@/lib/auth/profile-events';
import { queryKeys } from '@/lib/query/keys';
import { plannedStaleTimes } from '@/lib/query/policies';
import { QueryHttpError } from '@/lib/query/http';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';

export type UserProfileDto = {
  id?: string;
  username: string | null;
  displayName: string | null;
  avatarUrl?: string | null;
  timezone: string;
  email: string | null;
  onboardingCompletedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
};

type ProfileApiResponse = {
  profile?: UserProfileDto;
};

const PROFILE_RETRY_ATTEMPTS = 8;
const PROFILE_RETRY_DELAY_MS = 200;

export const userProfileQueryPolicy = {
  staleTime: plannedStaleTimes.userProfile,
  gcTime: 30 * 60_000,
  refetchOnWindowFocus: false,
  refetchOnMount: true,
  refetchInterval: false as const,
  retry: false as const,
} as const;

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchProfileResponse(
  signal: AbortSignal | undefined,
  waitForSession: boolean
): Promise<Response> {
  const maxAttempts = waitForSession ? PROFILE_RETRY_ATTEMPTS : 1;
  let last!: Response;
  for (let i = 0; i < maxAttempts; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (i > 0) await sleep(PROFILE_RETRY_DELAY_MS, signal);
    last = await fetch('/api/user/profile', {
      credentials: 'include',
      cache: 'no-store',
      signal,
    });
    if (last.status !== 401) break;
  }
  return last;
}

/**
 * Shared account-scoped profile query. Header + OnboardingGate coalesce on the
 * same key so one in-flight GET serves both. Never put private profiles in a
 * public server cache.
 */
export function useUserProfile(options?: { waitForSession?: boolean; enabled?: boolean }) {
  const waitForSession = options?.waitForSession === true;
  const enabled = options?.enabled !== false;
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);
  const queryClient = useQueryClient();
  const [userId, setUserId] = useState<string | null>(null);
  const [sessionEmail, setSessionEmail] = useState<string | null>(null);
  const [authResolved, setAuthResolved] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function resolveUser() {
      const attempts = waitForSession ? PROFILE_RETRY_ATTEMPTS : 1;
      for (let i = 0; i < attempts; i++) {
        if (cancelled) return;
        const { data } = await supabase.auth.getUser();
        if (cancelled) return;
        if (data.user) {
          setUserId(data.user.id);
          setSessionEmail(data.user.email ?? null);
          setAuthResolved(true);
          return;
        }
        if (i + 1 < attempts) await sleep(PROFILE_RETRY_DELAY_MS);
      }
      if (!cancelled) {
        setUserId(null);
        setSessionEmail(null);
        setAuthResolved(true);
      }
    }

    void resolveUser();
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') return;
      setUserId(session?.user?.id ?? null);
      setSessionEmail(session?.user?.email ?? null);
      setAuthResolved(true);
    });
    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [supabase, waitForSession]);

  useEffect(() => {
    const onUpdated = () => {
      if (!userId) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile(userId) });
    };
    window.addEventListener(PROFILE_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(PROFILE_UPDATED_EVENT, onUpdated);
  }, [queryClient, userId]);

  const query = useQuery({
    queryKey: userId
      ? queryKeys.user.profile(userId)
      : (['cc', 'user', 'profile', 'anonymous'] as const),
    enabled: enabled && authResolved && !!userId,
    queryFn: async ({ signal }) => {
      const res = await fetchProfileResponse(signal, waitForSession);
      if (res.status === 401) {
        throw new QueryHttpError('Unauthorized', 401, null);
      }
      if (!res.ok) {
        throw new QueryHttpError(`Profile ${res.status}`, res.status, null);
      }
      const body = (await res.json()) as ProfileApiResponse;
      if (!body.profile) {
        throw new QueryHttpError('Missing profile', 500, null);
      }
      return {
        ...body.profile,
        email: body.profile.email ?? sessionEmail,
        timezone: body.profile.timezone ?? 'America/New_York',
      } satisfies UserProfileDto;
    },
    ...userProfileQueryPolicy,
  });

  return {
    ...query,
    userId,
    sessionEmail,
    authResolved,
    isGuest: authResolved && !userId,
  };
}
