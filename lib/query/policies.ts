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
 *
 * keepPreviousData is only safe when the UI gates on matching `stat` (and
 * treats isPlaceholderData as incompatible for season/date key changes).
 */
export const recentFormQueryPolicy = {
  staleTime: 5 * MS.minute,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: true,
  refetchOnMount: true,
  refetchInterval: false as const,
  retry: defaultQueryOptions.retry,
  placeholderData: keepPreviousData,
} as const;

/**
 * Scoreboard — lifecycle-aware interval is set per-query from live games.
 * Do not keepPreviousData across dates (wrong slate under today's label).
 */
export const scoreboardQueryPolicy = {
  staleTime: 15 * MS.second,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: true,
  refetchOnMount: true,
  retry: defaultQueryOptions.retry,
} as const;

/** Injury / rest card context — source timestamps live in the payload. */
export const scoreboardContextQueryPolicy = {
  staleTime: 2 * MS.minute,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: true,
  refetchOnMount: true,
  refetchInterval: false as const,
  retry: defaultQueryOptions.retry,
} as const;

/**
 * Stored odds overlay — client refresh ≥ 2 minutes (see stored-odds-refresh).
 * Presentation freshness (45-minute quote window) is computed from payload times.
 */
export const storedOddsQueryPolicy = {
  staleTime: 90 * MS.second,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: true,
  refetchOnMount: true,
  refetchInterval: 120_000 as const,
  retry: defaultQueryOptions.retry,
} as const;

/** Context Signals / insights — league-wide, independent of slate date. */
export const insightsQueryPolicy = {
  staleTime: 5 * MS.minute,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: true,
  refetchOnMount: true,
  refetchInterval: false as const,
  retry: defaultQueryOptions.retry,
} as const;

/** Bet Feed — account-scoped day list. */
export const betFeedQueryPolicy = {
  staleTime: 60 * MS.second,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: true,
  refetchOnMount: true,
  refetchInterval: false as const,
  retry: defaultQueryOptions.retry,
} as const;

/** Documented starting policies (client cache only). */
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
  scoreboard: 15 * MS.second,
  scoreboardContext: 2 * MS.minute,
  storedOdds: 90 * MS.second,
  insights: 5 * MS.minute,
  betFeed: 60 * MS.second,
} as const;
