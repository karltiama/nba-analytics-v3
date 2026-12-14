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

  scoreboard: {
    all: ['cc', 'scoreboard'] as const,
    byDate: (dateEt: string) => ['cc', 'scoreboard', 'date', dateEt] as const,
  },

  scoreboardContext: {
    all: ['cc', 'scoreboard-context'] as const,
    byDate: (dateEt: string) => ['cc', 'scoreboard-context', 'date', dateEt] as const,
  },

  storedOdds: {
    all: ['cc', 'stored-odds'] as const,
    byDate: (dateEt: string, slateKey: string) =>
      ['cc', 'stored-odds', 'date', dateEt, 'slate', slateKey] as const,
  },

  liveUpdates: {
    all: ['cc', 'live-updates'] as const,
    byDate: (dateEt: string) => ['cc', 'live-updates', 'date', dateEt] as const,
  },

  insights: {
    all: ['cc', 'insights'] as const,
    /** League-wide Context Signals — season isolates cache across season pin changes. */
    recent: (season: string) => ['cc', 'insights', 'recent', season] as const,
  },

  betFeed: {
    all: ['cc', 'bet-feed'] as const,
    byDate: (userId: string, dateEt: string) =>
      ['cc', 'bet-feed', 'user', userId, 'date', dateEt] as const,
  },

  user: {
    all: ['cc', 'user'] as const,
    profile: (userId: string) => ['cc', 'user', 'profile', userId] as const,
    settings: (userId: string) => ['cc', 'user', 'settings', userId] as const,
  },
} as const;
