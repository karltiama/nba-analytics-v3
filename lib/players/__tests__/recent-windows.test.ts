import { describe, expect, it } from 'vitest';
import { recentWindows } from '../recent-windows';

function log(gameId: string, startTime: string, points: number | null, minutes: number | string | null = 30) {
  return {
    gameId,
    startTime,
    points,
    rebounds: points == null ? null : 4,
    assists: points == null ? null : 3,
    minutes,
    fieldGoalsMade: points == null ? null : 8,
    fieldGoalsAttempted: points == null ? null : 16,
  };
}

describe('current-season recent windows', () => {
  it('keeps November 18 at rank 7 for the reported player logs', () => {
    const newer = ['2026-12-02', '2026-11-30', '2026-11-28', '2026-11-26', '2026-11-24', '2026-11-22'].map(
      (date, index) => log(`later-${index}`, `${date}T00:00:00.000Z`, 20)
    );
    const november18 = log('21718142', '2026-11-18T03:00:00.000Z', 18);
    const older = Array.from({ length: 13 }, (_, index) => log(`older-${index}`, `2026-11-${String(17 - index).padStart(2, '0')}T00:00:00.000Z`, 10));
    const windows = recentWindows([
      log('21718142', '2026-11-18T03:00:00.000Z', 18),
      ...older,
      ...newer,
      log('21718142', '2026-11-18T03:00:00.000Z', 99),
      log('dnp', '2026-12-03T00:00:00.000Z', null, '00'),
      log('future', '2026-12-04T00:00:00.000Z', 40),
    ], '2026-12-03T12:00:00.000Z');

    expect(windows.games_played).toBe(20);
    expect(windows.last_5.game_ids).not.toContain('21718142');
    expect(windows.last_10.game_ids).toContain('21718142');
    expect(windows.last_20.game_ids).toContain('21718142');
    expect(windows.last_10.game_ids[6]).toBe('21718142');
    expect(windows.last_5.avg_points).toBe(20);
    expect(november18.points).toBe(18);
  });

  it('does not treat a missing point total as zero', () => {
    const windows = recentWindows([
      log('played-null', '2026-12-01T00:00:00.000Z', null, 28),
      log('played', '2026-11-30T00:00:00.000Z', 10, 30),
    ]);
    expect(windows.last_5.games).toBe(2);
    expect(windows.last_5.avg_points).toBe(10);
    expect(windows.last_5.fg_pct).toBe(50);
  });
});
