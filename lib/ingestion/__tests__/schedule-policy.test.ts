import { describe, expect, it } from 'vitest';
import type { StoredScoreboardGame } from '@/lib/scoreboard/contract';
import { planScoreboardTick } from '@/lib/scoreboard/planner';
import {
  countAlignedPregamePulls,
  isDailyPropsInstant,
  pollIsDue,
  pregameCollectionMode,
  projectGame,
  scoreboardCadence,
  simulateScoreboardDay,
  type ScheduleSnapshot,
} from '@/lib/ingestion/schedule-policy';

const MIN = 60_000;
const START = '2026-12-02T05:00:00.000Z';
const END = '2026-12-03T05:00:00.000Z';
const TIP = '2026-12-02T20:00:00.000Z';
const FINAL = '2026-12-02T22:30:00.000Z';

function at(iso: string): Date {
  return new Date(iso);
}

function snap(games: ScheduleSnapshot['games'], observedAt: string | null, refreshFailed = false): ScheduleSnapshot {
  return { games, observedAt, refreshFailed };
}

function game(id: string, tipoff: string | null, status: ScheduleSnapshot['games'][number]['status']) {
  return { id, tipoff, status };
}

describe('scoreboard cadence', () => {
  it('uses the hourly cadence for an empty fresh slate and for a confirmed final slate', () => {
    const empty = scoreboardCadence(snap([], START), at(START));
    const done = scoreboardCadence(
      snap(
        [game('a', TIP, 'final'), game('b', TIP, 'postponed'), game('c', TIP, 'canceled')],
        '2026-12-02T22:30:00.000Z'
      ),
      at('2026-12-02T23:00:00.000Z')
    );
    expect(empty).toMatchObject({ intervalMs: 60 * MIN, reason: 'slate_idle', observation: 'fresh' });
    expect(done).toMatchObject({ intervalMs: 60 * MIN, reason: 'slate_idle' });
  });

  it('keeps one-minute polling for live, halftime, overtime, delay, and unknown status', () => {
    const now = at('2026-12-03T05:30:00.000Z');
    for (const status of ['live', 'halftime', 'overtime', 'delayed', 'unknown'] as const) {
      const cadence = scoreboardCadence(
        snap([game('a', '2026-12-03T02:00:00.000Z', status)], '2026-12-03T05:00:00.000Z'),
        now,
        'product'
      );
      expect(cadence.intervalMs).toBe(MIN);
      expect(cadence.reason).toBe('live_or_unconfirmed');
    }
  });

  it('does not stop a game that is still scheduled after its tip, including across midnight', () => {
    const cadence = scoreboardCadence(
      snap([game('late', '2026-12-03T04:30:00.000Z', 'scheduled')], '2026-12-03T04:40:00.000Z'),
      at('2026-12-03T05:15:00.000Z')
    );
    expect(cadence).toMatchObject({ intervalMs: MIN, reason: 'tip_passed_unconfirmed' });
  });

  it('polls every minute inside 15 minutes of tip and not on the coarser product band before that', () => {
    const imminent = scoreboardCadence(
      snap([game('a', TIP, 'scheduled')], '2026-12-02T19:40:00.000Z'),
      at('2026-12-02T19:50:00.000Z'),
      'product'
    );
    const afternoon = scoreboardCadence(
      snap([game('a', TIP, 'scheduled')], '2026-12-02T12:00:00.000Z'),
      at('2026-12-02T12:00:00.000Z'),
      'product'
    );
    expect(imminent).toMatchObject({ intervalMs: MIN, reason: 'imminent' });
    expect(afternoon).toMatchObject({ intervalMs: 60 * MIN, reason: 'before_tip_window' });
  });

  it('keeps the proposed 30-minute and 15-minute bands available for measurement', () => {
    const observed = '2026-12-02T12:00:00.000Z';
    const games = [game('a', TIP, 'scheduled')];
    expect(scoreboardCadence(snap(games, observed), at('2026-12-02T12:00:00.000Z'), 'proposed').intervalMs).toBe(
      30 * MIN
    );
    expect(scoreboardCadence(snap(games, observed), at('2026-12-02T18:30:00.000Z'), 'proposed').intervalMs).toBe(
      15 * MIN
    );
    expect(scoreboardCadence(snap(games, observed), at('2026-12-02T19:50:00.000Z'), 'proposed').intervalMs).toBe(MIN);
  });

  it('uses the soonest game when slates overlap', () => {
    const now = at('2026-12-02T23:00:00.000Z');
    const cadence = scoreboardCadence(
      snap(
        [game('done', '2026-12-02T20:00:00.000Z', 'final'), game('next', '2026-12-02T23:10:00.000Z', 'scheduled')],
        '2026-12-02T22:50:00.000Z'
      ),
      now
    );
    expect(cadence.reason).toBe('imminent');
  });

  it('follows a postponed game by its new tip and leaves a postponed game with no tip on the idle cadence', () => {
    const now = at('2026-12-02T12:00:00.000Z');
    const moved = scoreboardCadence(
      snap([game('a', '2026-12-02T23:00:00.000Z', 'postponed')], '2026-12-02T12:00:00.000Z'),
      now,
      'proposed'
    );
    const untipped = scoreboardCadence(
      snap([game('a', null, 'postponed')], '2026-12-02T12:00:00.000Z'),
      now
    );
    expect(moved.reason).toBe('before_two_hours');
    expect(untipped).toMatchObject({ intervalMs: 60 * MIN, reason: 'slate_idle' });
  });

  it('recovers on a stale, missing, or failed snapshot instead of treating the slate as finished', () => {
    const finished = [game('a', TIP, 'final')];
    const stale = scoreboardCadence(snap(finished, '2026-12-02T12:00:00.000Z'), at('2026-12-02T14:00:01.000Z'));
    const missing = scoreboardCadence(snap([], null), at(START));
    const failed = scoreboardCadence(snap(finished, '2026-12-02T22:59:00.000Z', true), at('2026-12-02T23:00:00.000Z'));
    expect(stale).toMatchObject({ intervalMs: 15 * MIN, reason: 'schedule_stale' });
    expect(missing).toMatchObject({ intervalMs: 15 * MIN, reason: 'schedule_unobserved' });
    expect(failed).toMatchObject({ intervalMs: 15 * MIN, reason: 'schedule_refresh_failed' });
  });

  it('keeps one-minute polling when the last snapshot says the game is live and the refresh then fails', () => {
    const cadence = scoreboardCadence(
      snap([game('a', TIP, 'live')], '2026-12-02T20:30:00.000Z', true),
      at('2026-12-02T21:00:00.000Z')
    );
    expect(cadence).toMatchObject({ intervalMs: MIN, reason: 'live_or_unconfirmed', observation: 'failed' });
  });

  it('sees a newly added or rescheduled game on the next snapshot', () => {
    const now = at('2026-12-02T19:50:00.000Z');
    const before = scoreboardCadence(snap([], '2026-12-02T19:50:00.000Z'), now);
    const added = scoreboardCadence(
      snap([game('new', '2026-12-02T20:00:00.000Z', 'scheduled')], '2026-12-02T19:50:00.000Z'),
      now
    );
    expect(before.reason).toBe('slate_idle');
    expect(added.reason).toBe('imminent');
  });

  it('returns the same decision for a duplicate invocation and does not poll twice inside the interval', () => {
    const snapshot = snap([game('a', TIP, 'scheduled')], '2026-12-02T12:00:00.000Z');
    const now = at('2026-12-02T12:00:30.000Z');
    const first = scoreboardCadence(snapshot, now, 'product');
    const second = scoreboardCadence(snapshot, now, 'product');
    expect(second).toEqual(first);
    expect(pollIsDue('2026-12-02T12:00:00.000Z', first.intervalMs, now)).toBe(false);
    expect(pollIsDue('2026-12-02T11:00:00.000Z', first.intervalMs, now)).toBe(true);
  });

  it('uses recovery when a scheduled game has no tip time', () => {
    const cadence = scoreboardCadence(
      snap([game('a', null, 'scheduled')], START),
      at(START)
    );
    expect(cadence).toMatchObject({ intervalMs: 15 * MIN, reason: 'missing_tipoff' });
  });
});

describe('representative slates', () => {
  const oneGame = [{ id: 'a', tipoff: TIP, finalAt: FINAL }];
  const overlapping = [
    { id: 'a', tipoff: '2026-12-03T00:00:00.000Z', finalAt: '2026-12-03T02:30:00.000Z' },
    { id: 'b', tipoff: '2026-12-03T00:30:00.000Z', finalAt: '2026-12-03T03:00:00.000Z' },
    { id: 'c', tipoff: '2026-12-03T01:00:00.000Z', finalAt: '2026-12-03T03:30:00.000Z' },
  ];

  it('counts an off day, one afternoon game, and three overlapping games', () => {
    const off = simulateScoreboardDay({ games: [], start: START, end: END, profile: 'product' });
    const afternoon = simulateScoreboardDay({ games: oneGame, start: START, end: END, profile: 'product' });
    const proposed = simulateScoreboardDay({ games: oneGame, start: START, end: END, profile: 'proposed' });
    const night = simulateScoreboardDay({ games: overlapping, start: START, end: END, profile: 'product' });

    expect(off).toEqual({ fixedInvocations: 1440, gamesPolls: 24, liveBoxPolls: 0 });
    expect(afternoon).toEqual({ fixedInvocations: 1440, gamesPolls: 186, liveBoxPolls: 150 });
    expect(proposed).toEqual({ fixedInvocations: 1440, gamesPolls: 204, liveBoxPolls: 150 });
    expect(night).toEqual({ fixedInvocations: 1440, gamesPolls: 245, liveBoxPolls: 210 });
  });

  it('projects a midnight game as live after the calendar flips and final only at finalAt', () => {
    const game = { id: 'late', tipoff: '2026-12-03T04:30:00.000Z', finalAt: '2026-12-03T07:00:00.000Z' };
    expect(projectGame(game, at('2026-12-03T05:15:00.000Z')).status).toBe('live');
    expect(projectGame(game, at('2026-12-03T07:00:00.000Z')).status).toBe('final');
  });
});

describe('current scoreboard planner', () => {
  it('discovers an empty slate eight times in a day', () => {
    const start = Date.parse(START);
    const end = Date.parse(END);
    let lastGames: string | null = null;
    let gamesRequests = 0;
    let lastReason = '';
    for (let t = start; t < end; t += MIN) {
      const plan = planScoreboardTick({ now: new Date(t), games: [], lastGamesRequestAt: lastGames });
      lastReason = plan.reason;
      if (!plan.gamesRequest) continue;
      gamesRequests += 1;
      lastGames = new Date(t).toISOString();
    }
    expect(gamesRequests).toBe(8);
    expect(lastReason).toBe('no_games_discovery_not_due');
  });

  it('makes fewer games requests than either new profile on the same afternoon slate', () => {
    const tip = Date.parse(TIP);
    const finalAt = Date.parse(FINAL);
    const start = Date.parse(START);
    const end = Date.parse(END);
    let lastGames: string | null = null;
    let gamesRequests = 0;
    let boxRequests = 0;
    for (let t = start; t < end; t += MIN) {
      const live = t >= tip && t < finalAt;
      const finished = t >= finalAt;
      const stored: StoredScoreboardGame = {
        gameId: 'a',
        season: 2026,
        seasonType: 'regular',
        seasonTypeSource: 'request_season_type',
        etDate: '2026-12-02',
        scheduledTip: TIP,
        homeTeamId: '1',
        homeAbbr: 'BOS',
        homeName: null,
        homeScore: live || finished ? 100 : 0,
        visitorTeamId: '2',
        visitorAbbr: 'NYK',
        visitorName: null,
        visitorScore: live || finished ? 98 : 0,
        providerStatus: null,
        providerStatusState: null,
        period: live ? 2 : finished ? 4 : 0,
        clock: null,
        overtimePeriods: 0,
        lifecycle: finished ? 'final' : live ? 'live' : 'scheduled',
        gamesRequestId: 'req',
        firstObservedAt: START,
        lastObservedAt: new Date(t).toISOString(),
        lastChangedAt: live ? new Date(t).toISOString() : START,
        terminalConfirmations: finished ? 2 : 0,
        finalObservedAt: finished ? FINAL : null,
        pollingState: finished ? 'complete' : 'pending',
        boxCompleteness: finished ? 'verified_final' : 'none',
        boxRequestId: null,
        boxObservedAt: null,
        finalBoxAttempts: 0,
      };
      const plan = planScoreboardTick({ now: new Date(t), games: [stored], lastGamesRequestAt: lastGames });
      if (plan.gamesRequest) {
        gamesRequests += 1;
        lastGames = new Date(t).toISOString();
      }
      if (plan.boxRequest) boxRequests += 1;
    }
    expect(gamesRequests).toBe(172);
    expect(boxRequests).toBe(150);
  });
});

describe('pregame props and odds', () => {
  const tip = '2026-12-03T00:00:00.000Z';

  it('keeps one closing pull and stops before tip', () => {
    expect(pregameCollectionMode({ tipoff: tip, status: 'scheduled' }, at('2026-12-02T23:50:00.000Z'))).toEqual({
      mode: 'closing',
      closesLine: true,
    });
    expect(pregameCollectionMode({ tipoff: tip, status: 'scheduled' }, at('2026-12-02T23:45:00.000Z')).mode).toBe(
      'five_minutes'
    );
    expect(pregameCollectionMode({ tipoff: tip, status: 'scheduled' }, at('2026-12-02T23:51:00.000Z')).mode).toBe(
      'stopped'
    );
    expect(pregameCollectionMode({ tipoff: tip, status: 'live' }, at('2026-12-02T23:50:00.000Z')).closesLine).toBe(
      false
    );
    expect(pregameCollectionMode({ tipoff: null, status: 'scheduled' }, at(tip)).mode).toBe('unscheduled');
  });

  it('places the four-hour, two-hour, and thirty-minute windows', () => {
    expect(pregameCollectionMode({ tipoff: tip, status: 'scheduled' }, at('2026-12-02T20:00:00.000Z')).mode).toBe(
      'four_hours'
    );
    expect(pregameCollectionMode({ tipoff: tip, status: 'scheduled' }, at('2026-12-02T19:44:00.000Z')).mode).toBe(
      'idle'
    );
    expect(pregameCollectionMode({ tipoff: tip, status: 'scheduled' }, at('2026-12-02T22:00:00.000Z')).mode).toBe(
      'fifteen_minutes'
    );
    expect(pregameCollectionMode({ tipoff: tip, status: 'scheduled' }, at('2026-12-02T23:30:00.000Z')).mode).toBe(
      'five_minutes'
    );
    expect(pregameCollectionMode({ tipoff: tip, status: 'postponed' }, at('2026-12-02T22:00:00.000Z')).mode).toBe(
      'stopped'
    );
  });

  it('counts one four-hour pull, six quarter-hour pulls, four five-minute pulls, and one closing pull', () => {
    expect(countAlignedPregamePulls(tip)).toEqual({ fourHours: 1, fifteen: 6, five: 4, closing: 1 });
  });

  it('recognizes the existing daily props hours in Eastern time', () => {
    expect(isDailyPropsInstant(at('2026-12-02T13:00:00.000Z'))).toBe(true);
    expect(isDailyPropsInstant(at('2026-12-02T17:00:00.000Z'))).toBe(true);
    expect(isDailyPropsInstant(at('2026-12-02T19:00:00.000Z'))).toBe(true);
    expect(isDailyPropsInstant(at('2026-12-02T13:15:00.000Z'))).toBe(false);
    expect(isDailyPropsInstant(at('2026-12-02T18:00:00.000Z'))).toBe(false);
  });
});
