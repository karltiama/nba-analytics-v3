/**
 * Feature-level freshness for TanStack Query.
 * These are *client cache* TTLs, not provider/source-data freshness.
 */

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

/** Recent Form strip — league-wide, slow SQL; reuse aggressively on the client. */
export const recentFormQueryPolicy = {
  staleTime: 5 * MS.minute,
  gcTime: 30 * MS.minute,
  refetchOnWindowFocus: true,
  refetchOnMount: false,
  refetchInterval: false as const,
  retry: defaultQueryOptions.retry,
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
