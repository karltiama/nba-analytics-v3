import { describe, expect, it } from 'vitest';
import { isPlayedCountingLog, recentWindows, type RecentLog } from '../recent-windows';

function log(
  gameId: string,
  startTime: string,
  points: number | null,
  minutes: number | string | null = 30,
  extra: Partial<RecentLog> = {}
): RecentLog {
  return {
    gameId,
    startTime,
    points,
    rebounds: points == null ? null : 4,
    assists: points == null ? null : 3,
    minutes,
    fieldGoalsMade: points == null ? null : 8,
    fieldGoalsAttempted: points == null ? null : 16,
    ...extra,
  };
}

describe('isPlayedCountingLog', () => {
  it('excludes minutes token 00 DNP even when counting stats are zeroed', () => {
    expect(isPlayedCountingLog(log('dnp-00', '2026-12-01T00:00:00.000Z', 0, '00'))).toBe(false);
  });

  it('excludes 2026-27 BallDontLie DNP stored as 0 with no box', () => {
    expect(
      isPlayedCountingLog(
        log('dnp-0', '2026-12-01T00:00:00.000Z', 0, '0', {
          rebounds: 0,
          assists: 0,
          fieldGoalsMade: 0,
          fieldGoalsAttempted: 0,
          threePointersMade: 0,
          freeThrowsAttempted: 0,
        })
      )
    ).toBe(false);
  });

  it('includes a legitimate scoreless played game with minutes', () => {
    expect(isPlayedCountingLog(log('zero-pts', '2026-12-01T00:00:00.000Z', 0, 18))).toBe(true);
  });

  it('includes clock-format played minutes', () => {
    expect(isPlayedCountingLog(log('clock', '2026-12-01T00:00:00.000Z', 12, '22:51'))).toBe(true);
  });

  it('excludes missing minutes', () => {
    expect(isPlayedCountingLog(log('missing', '2026-12-01T00:00:00.000Z', 10, null))).toBe(false);
  });
});

describe('current-season recent windows', () => {
  it('keeps November 18 at rank 7 for the reported player logs', () => {
    const newer = ['2026-12-02', '2026-11-30', '2026-11-28', '2026-11-26', '2026-11-24', '2026-11-22'].map(
      (date, index) => log(`later-${index}`, `${date}T00:00:00.000Z`, 20)
    );
    const november18 = log('21718142', '2026-11-18T03:00:00.000Z', 18);
    const older = Array.from({ length: 13 }, (_, index) =>
      log(`older-${index}`, `2026-11-${String(17 - index).padStart(2, '0')}T00:00:00.000Z`, 10)
    );
    const windows = recentWindows(
      [
        log('21718142', '2026-11-18T03:00:00.000Z', 18),
        ...older,
        ...newer,
        log('21718142', '2026-11-18T03:00:00.000Z', 99),
        log('dnp', '2026-12-03T00:00:00.000Z', null, '00'),
        log('future', '2026-12-04T00:00:00.000Z', 40),
      ],
      '2026-12-03T12:00:00.000Z'
    );

    expect(windows.games_played).toBe(20);
    expect(windows.last_5.game_ids).not.toContain('21718142');
    expect(windows.last_10.game_ids).toContain('21718142');
    expect(windows.last_20.game_ids).toContain('21718142');
    expect(windows.last_10.game_ids[6]).toBe('21718142');
    expect(windows.last_5.avg_points).toBe(20);
    expect(november18.points).toBe(18);
  });

  it('does not treat a missing point total as zero when minutes show played', () => {
    const windows = recentWindows([
      log('played-null', '2026-12-01T00:00:00.000Z', null, 28),
      log('played', '2026-11-30T00:00:00.000Z', 10, 30),
    ]);
    expect(windows.last_5.games).toBe(2);
    expect(windows.last_5.avg_points).toBe(10);
    expect(windows.last_5.fg_pct).toBe(50);
  });

  it('skips DNP zeros so L5 uses the newest five appearances', () => {
    const windows = recentWindows([
      log('g1', '2026-12-02T00:00:00.000Z', 27, 31),
      log('g2', '2026-11-29T00:00:00.000Z', 36, 32),
      log('g3', '2026-11-28T00:00:00.000Z', 22, 31),
      log('g4', '2026-11-25T00:00:00.000Z', 32, 36),
      log('dnp', '2026-11-22T00:00:00.000Z', 0, '00', {
        rebounds: 0,
        assists: 0,
        fieldGoalsMade: 0,
        fieldGoalsAttempted: 0,
      }),
      log('g5', '2026-11-19T00:00:00.000Z', 27, 32),
      log('g6', '2026-11-17T00:00:00.000Z', 20, 28),
    ]);
    expect(windows.last_5.game_ids).toEqual(['g1', 'g2', 'g3', 'g4', 'g5']);
    expect(windows.last_5.game_ids).not.toContain('dnp');
    expect(windows.last_5.avg_points).toBe(28.8);
    expect(windows.last_5.games).toBe(5);
  });

  it('returns honest sample sizes when fewer than N games are available', () => {
    const windows = recentWindows([
      log('only-1', '2026-12-01T00:00:00.000Z', 8, 20),
      log('only-2', '2026-11-30T00:00:00.000Z', 10, 22),
    ]);
    expect(windows.games_played).toBe(2);
    expect(windows.last_5.games).toBe(2);
    expect(windows.last_10.games).toBe(2);
    expect(windows.last_20.games).toBe(2);
  });

  it('excludes future starts via asOf without inventing unfinished games', () => {
    const windows = recentWindows(
      [
        log('future', '2026-12-10T00:00:00.000Z', 40, 30),
        log('played', '2026-12-01T00:00:00.000Z', 12, 28),
      ],
      '2026-12-03T00:00:00.000Z'
    );
    expect(windows.last_5.game_ids).toEqual(['played']);
  });

  it('mixes DNP, scoreless played, and clock minutes without using points alone', () => {
    const windows = recentWindows([
      log('scoreless', '2026-12-03T00:00:00.000Z', 0, '12:00', {
        rebounds: 2,
        assists: 1,
        fieldGoalsMade: 0,
        fieldGoalsAttempted: 4,
      }),
      log('dnp', '2026-12-02T00:00:00.000Z', 0, '0', {
        rebounds: 0,
        assists: 0,
        fieldGoalsMade: 0,
        fieldGoalsAttempted: 0,
        freeThrowsAttempted: 0,
        threePointersMade: 0,
      }),
      log('scored', '2026-12-01T00:00:00.000Z', 15, '30:00'),
    ]);
    expect(windows.last_5.game_ids).toEqual(['scoreless', 'scored']);
    expect(windows.last_5.avg_points).toBe(7.5);
  });
});
