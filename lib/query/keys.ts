/**
 * Central query-key factories. Keep keys serializable and stable.
 * Account-scoped keys must include a user id segment when the payload is private.
 */

export const queryKeys = {
  root: ['cc'] as const,

  /** League-wide Recent Form strip (auth-gated access; shared payload). */
  recentForm: {
    all: ['cc', 'recent-form'] as const,
    /**
     * Include season + ET as-of day so season transitions and day rollover
     * cannot reuse an incompatible client entry. Stat/limit keep cache isolation.
     */
    strip: (stat: string, limit: number, season: string, asOfEt: string) =>
      ['cc', 'recent-form', 'strip', season, asOfEt, stat, limit] as const,
  },

  /** Placeholder shapes for future migrations — do not wire unless needed. */
  user: {
    all: ['cc', 'user'] as const,
    profile: (userId: string) => ['cc', 'user', 'profile', userId] as const,
    settings: (userId: string) => ['cc', 'user', 'settings', userId] as const,
  },
} as const;
