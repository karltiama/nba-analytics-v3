/**
 * Feature-level freshness for TanStack Query.
 * These are *client cache* TTLs, not provider/source-data freshness.
 */

import { keepPreviousData } from '@tanstack/react-query';

export const MS = {
  second: 1_000,
  minute: 60_000,
  hour: 3_600_000,
} as const;

/** Conservative defaults — override per feature hook. */
export const defaultQueryOptions = {
  staleTime: 30 * MS.second,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: false,
  refetchOnReconnect: true,
  retry: (failureCount: number, error: unknown) => {
    const status = (error as { status?: number } | null)?.status;
    if (status === 401 || status === 403 || status === 404) return false;
    if (status != null && status >= 400 && status < 500) return false;
    return failureCount < 2;
  },
} as const;

/**
 * Recent Form strip — league-wide, slow SQL.
 * Fresh entries reuse without a network request; stale entries revalidate on
 * remount / focus while keeping previous data visible (no skeleton swap).
 */
export const recentFormQueryPolicy = {
  staleTime: 5 * MS.minute,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: true,
  /** Revalidate when stale on route return; skip when still fresh. */
  refetchOnMount: true,
  refetchInterval: false as const,
  retry: defaultQueryOptions.retry,
  /** Stat / season key changes keep prior cards painted during background fetch. */
  placeholderData: keepPreviousData,
} as const;

/** Documented starting policies for future migrations (not all wired yet). */
export const plannedStaleTimes = {
  recentForm: 5 * MS.minute,
  seasonAverages: 15 * MS.minute,
  teamStatistics: 5 * MS.minute,
  injuryReports: 5 * MS.minute,
  upcomingGameOdds: 1 * MS.minute,
  currentPlayerProps: 45 * MS.second,
  liveScoreboard: 20 * MS.second,
  finalGameResults: 15 * MS.minute,
  immutableHistorical: 1 * MS.hour,
  userProfile: 5 * MS.minute,
} as const;
