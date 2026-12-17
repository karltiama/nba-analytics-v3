/**
 * Pure schedule windows for ingestion. No provider calls, no database, no clocks of its own.
 *
 * Scoreboard has two profiles because the proposed pregame bands were checked against the
 * page the collector already feeds. That page starts reading at 15 minutes before tip
 * (SCOREBOARD_REFRESH_LEAD_MS) and the collector already polls every minute inside that
 * window. The 30-minute and 15-minute bands would add provider calls the page does not show.
 * `product` is the profile a later scoreboard change would use. `proposed` keeps the
 * original bands so the extra cost is measured rather than implied.
 *
 * Props and odds are classified here and are not wired to a collector. The closing mode is
 * one pull, matching the existing [T-10, T-15) window. It is not a five-minute series.
 */

export const SCOREBOARD_INTERVAL_MS = {
  hot: 60_000,
  approaching: 15 * 60_000,
  distant: 30 * 60_000,
  idle: 60 * 60_000,
  recovery: 15 * 60_000,
} as const;

export const SCOREBOARD_LEAD_MS = {
  /** Same lead the scoreboard page already uses. */
  hot: 15 * 60_000,
  approaching: 2 * 60 * 60_000,
} as const;

/** A snapshot older than this cannot be treated as a completed slate. */
export const SCHEDULE_STALE_MS = 2 * 60 * 60_000;

export const PREGAME_WINDOWS_MS = {
  closingStart: 10 * 60_000,
  closingEnd: 15 * 60_000,
  fiveMinute: 30 * 60_000,
  fifteenMinute: 2 * 60 * 60_000,
  fourHour: 4 * 60 * 60_000,
  fourHourSlot: 15 * 60_000,
} as const;

/** Existing broad props crons: 08:00, 12:00, and 14:00 America/New_York. */
export const DAILY_PROPS_ET_HOURS = [8, 12, 14] as const;

export type ScheduleGameStatus =
  | 'scheduled'
  | 'delayed'
  | 'live'
  | 'halftime'
  | 'overtime'
  | 'final'
  | 'postponed'
  | 'canceled'
  | 'unknown';

export type ScheduleGame = {
  id: string;
  tipoff: string | null;
  status: ScheduleGameStatus;
};

export type ScheduleSnapshot = {
  games: readonly ScheduleGame[];
  observedAt: string | null;
  refreshFailed?: boolean;
};

export type ScoreboardProfile = 'proposed' | 'product';

export type ScoreboardCadence = {
  intervalMs: number;
  reason: string;
  observation: 'fresh' | 'missing' | 'failed' | 'stale';
};

export type PregameMode =
  | 'stopped'
  | 'closing'
  | 'five_minutes'
  | 'fifteen_minutes'
  | 'four_hours'
  | 'idle'
  | 'unscheduled';

export type PregameDecision = {
  mode: PregameMode;
  /** True only for the single closing pull. Other refreshes must not be stored as the closing line. */
  closesLine: boolean;
};

const HOT_STATUSES: ReadonlySet<ScheduleGameStatus> = new Set([
  'live',
  'halftime',
  'overtime',
  'delayed',
  'unknown',
]);

const LIVE_BOX_STATUSES: ReadonlySet<ScheduleGameStatus> = new Set(['live', 'halftime', 'overtime']);

function tipMs(tipoff: string | null): number | null {
  if (!tipoff) return null;
  const parsed = Date.parse(tipoff);
  return Number.isFinite(parsed) ? parsed : null;
}

function observationOf(snapshot: ScheduleSnapshot, now: Date): ScoreboardCadence['observation'] {
  if (snapshot.refreshFailed) return 'failed';
  if (!snapshot.observedAt) return 'missing';
  const observed = Date.parse(snapshot.observedAt);
  if (!Number.isFinite(observed)) return 'missing';
  const age = now.getTime() - observed;
  if (age < 0 || age > SCHEDULE_STALE_MS) return 'stale';
  return 'fresh';
}

function classifyGames(
  games: readonly ScheduleGame[],
  now: Date,
  profile: ScoreboardProfile
): { intervalMs: number; reason: string; hot: boolean } {
  const t = now.getTime();
  if (games.some((game) => HOT_STATUSES.has(game.status))) {
    return { intervalMs: SCOREBOARD_INTERVAL_MS.hot, reason: 'live_or_unconfirmed', hot: true };
  }

  const unconfirmed = games.some((game) => {
    if (game.status !== 'scheduled') return false;
    const tip = tipMs(game.tipoff);
    return tip != null && tip <= t;
  });
  if (unconfirmed) {
    return { intervalMs: SCOREBOARD_INTERVAL_MS.hot, reason: 'tip_passed_unconfirmed', hot: true };
  }

  if (games.some((game) => game.status === 'scheduled' && tipMs(game.tipoff) == null)) {
    return { intervalMs: SCOREBOARD_INTERVAL_MS.recovery, reason: 'missing_tipoff', hot: false };
  }

  const futureTips = games
    .filter((game) => game.status === 'scheduled' || game.status === 'postponed')
    .map((game) => tipMs(game.tipoff))
    .filter((tip): tip is number => tip != null && tip > t);
  if (futureTips.length === 0) {
    return { intervalMs: SCOREBOARD_INTERVAL_MS.idle, reason: 'slate_idle', hot: false };
  }

  const lead = Math.min(...futureTips) - t;
  if (lead <= SCOREBOARD_LEAD_MS.hot) {
    return { intervalMs: SCOREBOARD_INTERVAL_MS.hot, reason: 'imminent', hot: true };
  }
  if (profile === 'proposed' && lead <= SCOREBOARD_LEAD_MS.approaching) {
    return { intervalMs: SCOREBOARD_INTERVAL_MS.approaching, reason: 'within_two_hours', hot: false };
  }
  if (profile === 'proposed') {
    return { intervalMs: SCOREBOARD_INTERVAL_MS.distant, reason: 'before_two_hours', hot: false };
  }
  return { intervalMs: SCOREBOARD_INTERVAL_MS.idle, reason: 'before_tip_window', hot: false };
}

/**
 * Next scoreboard interval. A known live, delayed, overtime, or imminent game stays at
 * one minute even when the snapshot is stale. A stale or missing snapshot is never
 * treated as a finished slate: the interval becomes the 15-minute recovery cadence.
 */
export function scoreboardCadence(
  snapshot: ScheduleSnapshot,
  now: Date,
  profile: ScoreboardProfile = 'product'
): ScoreboardCadence {
  const observation = observationOf(snapshot, now);
  const classified = classifyGames(snapshot.games, now, profile);
  if (observation !== 'fresh' && !classified.hot) {
    const reason =
      observation === 'failed'
        ? 'schedule_refresh_failed'
        : observation === 'missing'
          ? 'schedule_unobserved'
          : 'schedule_stale';
    return { intervalMs: SCOREBOARD_INTERVAL_MS.recovery, reason, observation };
  }
  return { intervalMs: classified.intervalMs, reason: classified.reason, observation };
}

/** Same inputs, same answer. Recording lastPollAt is what stops a duplicate wake from calling the provider. */
export function pollIsDue(lastPollAt: string | null, intervalMs: number, now: Date): boolean {
  if (!lastPollAt) return true;
  const last = Date.parse(lastPollAt);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= intervalMs;
}

export type DayGame = {
  id: string;
  tipoff: string | null;
  finalAt?: string | null;
  fixedStatus?: ScheduleGameStatus;
};

export function projectGame(game: DayGame, now: Date): ScheduleGame {
  if (game.fixedStatus) return { id: game.id, tipoff: game.tipoff, status: game.fixedStatus };
  const tip = tipMs(game.tipoff);
  const finalAt = game.finalAt ? Date.parse(game.finalAt) : NaN;
  if (Number.isFinite(finalAt) && now.getTime() >= finalAt) {
    return { id: game.id, tipoff: game.tipoff, status: 'final' };
  }
  if (tip != null && now.getTime() >= tip) {
    return { id: game.id, tipoff: game.tipoff, status: 'live' };
  }
  return { id: game.id, tipoff: game.tipoff, status: 'scheduled' };
}

export type ScoreboardDayCount = {
  fixedInvocations: number;
  gamesPolls: number;
  liveBoxPolls: number;
};

/**
 * Walk one minute at a time. fixedInvocations is a one-minute EventBridge schedule.
 * gamesPolls is how often this profile would call /v1/games. liveBoxPolls counts only
 * polls that happen while a game is live, in halftime, or in overtime.
 */
export function simulateScoreboardDay(input: {
  games: readonly DayGame[];
  start: string;
  end: string;
  profile: ScoreboardProfile;
}): ScoreboardDayCount {
  const start = Date.parse(input.start);
  const end = Date.parse(input.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error('simulateScoreboardDay requires a forward UTC range');
  }
  if ((end - start) % 60_000 !== 0) {
    throw new Error('simulateScoreboardDay requires a range on whole minutes');
  }

  let observedAt = start;
  let lastPoll: number | null = null;
  let gamesPolls = 0;
  let liveBoxPolls = 0;
  for (let t = start; t < end; t += 60_000) {
    const now = new Date(t);
    const games = input.games.map((game) => projectGame(game, now));
    const cadence = scoreboardCadence(
      { games, observedAt: new Date(observedAt).toISOString(), refreshFailed: false },
      now,
      input.profile
    );
    if (!pollIsDue(lastPoll == null ? null : new Date(lastPoll).toISOString(), cadence.intervalMs, now)) {
      continue;
    }
    gamesPolls += 1;
    if (games.some((game) => LIVE_BOX_STATUSES.has(game.status))) liveBoxPolls += 1;
    lastPoll = t;
    observedAt = t;
  }
  return { fixedInvocations: (end - start) / 60_000, gamesPolls, liveBoxPolls };
}

/**
 * Pregame props or odds for one game. Closing is a single pull in [T-10, T-15).
 * Collection stops once that window opens, and it stops at tip. A five-minute
 * refresh must not be stored as the closing line.
 */
export function pregameCollectionMode(game: Pick<ScheduleGame, 'tipoff' | 'status'>, now: Date): PregameDecision {
  if (game.status !== 'scheduled') return { mode: 'stopped', closesLine: false };
  const tip = tipMs(game.tipoff);
  if (tip == null) return { mode: 'unscheduled', closesLine: false };
  const remaining = tip - now.getTime();
  if (remaining <= 0 || remaining < PREGAME_WINDOWS_MS.closingStart) {
    return { mode: 'stopped', closesLine: false };
  }
  if (remaining < PREGAME_WINDOWS_MS.closingEnd) {
    return { mode: 'closing', closesLine: true };
  }
  if (remaining <= PREGAME_WINDOWS_MS.fiveMinute) {
    return { mode: 'five_minutes', closesLine: false };
  }
  if (remaining <= PREGAME_WINDOWS_MS.fifteenMinute) {
    return { mode: 'fifteen_minutes', closesLine: false };
  }
  if (
    remaining >= PREGAME_WINDOWS_MS.fourHour &&
    remaining < PREGAME_WINDOWS_MS.fourHour + PREGAME_WINDOWS_MS.fourHourSlot
  ) {
    return { mode: 'four_hours', closesLine: false };
  }
  return { mode: 'idle', closesLine: false };
}

export type PregamePullCount = {
  fourHours: number;
  fifteen: number;
  five: number;
  closing: number;
};

/** Pulls for one scheduled game if a checker ran every minute and honored each mode's interval. */
export function countAlignedPregamePulls(tipoff: string): PregamePullCount {
  const tip = Date.parse(tipoff);
  if (!Number.isFinite(tip)) throw new Error('countAlignedPregamePulls requires a tipoff');
  const counts: PregamePullCount = { fourHours: 0, fifteen: 0, five: 0, closing: 0 };
  let lastMode: PregameMode | null = null;
  let lastPull: number | null = null;
  const start = tip - 6 * 60 * 60_000;
  for (let t = start; t < tip; t += 60_000) {
    const decision = pregameCollectionMode({ tipoff, status: 'scheduled' }, new Date(t));
    if (decision.mode === 'closing') {
      if (lastMode !== 'closing') counts.closing += 1;
      lastMode = 'closing';
      lastPull = t;
      continue;
    }
    if (decision.mode !== 'four_hours' && decision.mode !== 'fifteen_minutes' && decision.mode !== 'five_minutes') {
      continue;
    }
    const interval =
      decision.mode === 'five_minutes' ? 5 * 60_000 : decision.mode === 'fifteen_minutes' ? 15 * 60_000 : 15 * 60_000;
    if (decision.mode !== lastMode || lastPull == null || t - lastPull >= interval) {
      if (decision.mode === 'four_hours') counts.fourHours += 1;
      else if (decision.mode === 'fifteen_minutes') counts.fifteen += 1;
      else counts.five += 1;
      lastMode = decision.mode;
      lastPull = t;
    }
  }
  return counts;
}

export function isDailyPropsInstant(now: Date): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value);
  return minute === 0 && (DAILY_PROPS_ET_HOURS as readonly number[]).includes(hour);
}
