import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPlayerPropModelInputs,
  selectPlayedModelGames,
  MODEL_INPUT_FETCH_LIMIT,
} from '@/lib/betting/player-prop-inputs';
import { recentWindows } from '@/lib/players/recent-windows';
import type { GameLog } from '@/lib/players/types';
import { betWon } from '@/lib/historical/props-research';

vi.mock('@/lib/players/analytics-queries', () => ({
  getAnalyticsPlayerSeasonStats: vi.fn(),
  getAnalyticsPlayerGames: vi.fn(),
}));

vi.mock('@/lib/season', async () => {
  const actual = await vi.importActual<typeof import('@/lib/season')>('@/lib/season');
  return {
    ...actual,
    getAnalyticsSeason: vi.fn(() => '2026'),
  };
});

import {
  getAnalyticsPlayerGames,
  getAnalyticsPlayerSeasonStats,
} from '@/lib/players/analytics-queries';

const mockSeasonStats = getAnalyticsPlayerSeasonStats as ReturnType<typeof vi.fn>;
const mockGames = getAnalyticsPlayerGames as ReturnType<typeof vi.fn>;

function log(
  partial: Partial<GameLog> & Pick<GameLog, 'game_id' | 'start_time' | 'points' | 'minutes'>
): GameLog {
  return {
    game_date: partial.start_time.slice(0, 10),
    season: '2026',
    team_id: '1',
    team_abbr: 'MIL',
    team_name: 'Bucks',
    opponent_id: '2',
    opponent_abbr: 'OKC',
    opponent_name: 'Thunder',
    location: 'away',
    result: 'W',
    team_score: 110,
    opponent_score: 100,
    rebounds: partial.points == null ? null : 8,
    assists: partial.points == null ? null : 5,
    steals: 0,
    blocks: 0,
    turnovers: 0,
    field_goals_made: partial.points == null ? null : 10,
    field_goals_attempted: partial.points == null ? null : 18,
    three_pointers_made: partial.points == null ? null : 1,
    three_pointers_attempted: 3,
    free_throws_made: 2,
    free_throws_attempted: 4,
    plus_minus: 0,
    started: true,
    dnp_reason: null,
    offensive_rebounds: 2,
    defensive_rebounds: 6,
    personal_fouls: 2,
    ...partial,
  };
}

/** Legacy model behavior: average the newest raw N finals without DNP exclusion. */
function legacyRawWindow(games: GameLog[], n: number) {
  const slice = games.slice(0, n);
  const pts = slice.map((g) => g.points).filter((v): v is number => v != null && Number.isFinite(v));
  return {
    sample: slice.length,
    avgPts: pts.length === 0 ? 0 : pts.reduce((a, b) => a + b, 0) / pts.length,
    ids: slice.map((g) => g.game_id),
  };
}

describe('props model played participation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function dnp(gameId: string, startTime: string, minutes: string = '00'): GameLog {
    return log({
      game_id: gameId,
      start_time: startTime,
      points: 0,
      minutes,
      rebounds: 0,
      assists: 0,
      field_goals_made: 0,
      field_goals_attempted: 0,
      three_pointers_made: 0,
      free_throws_attempted: 0,
    });
  }

  it('excludes a DNP inside the newest five and reaches an older played game', () => {
    const games = [
      log({ game_id: 'g1', start_time: '2026-12-02T00:00:00.000Z', points: 27, minutes: 31 }),
      log({ game_id: 'g2', start_time: '2026-11-29T00:00:00.000Z', points: 36, minutes: 32 }),
      log({ game_id: 'g3', start_time: '2026-11-28T00:00:00.000Z', points: 22, minutes: 31 }),
      log({ game_id: 'g4', start_time: '2026-11-25T00:00:00.000Z', points: 32, minutes: 36 }),
      dnp('dnp', '2026-11-22T00:00:00.000Z'),
      log({ game_id: 'g5', start_time: '2026-11-19T00:00:00.000Z', points: 27, minutes: 34 }),
    ];
    const before = legacyRawWindow(games, 5);
    expect(before.avgPts).toBeCloseTo(23.4, 5);
    expect(before.ids).toContain('dnp');

    const after = selectPlayedModelGames(games, { limit: 5 });
    expect(after.map((g) => g.game_id)).toEqual(['g1', 'g2', 'g3', 'g4', 'g5']);
    expect(after.map((g) => g.game_id)).not.toContain('dnp');
    const avgPts = after.reduce((sum, g) => sum + (g.points ?? 0), 0) / after.length;
    expect(avgPts).toBeCloseTo(28.8, 5);
  });

  it('excludes multiple DNPs inside a raw ten-game feed and refills from older finals', () => {
    const played = Array.from({ length: 8 }, (_, i) =>
      log({
        game_id: `p${i}`,
        start_time: `2026-11-${String(20 - i).padStart(2, '0')}T00:00:00.000Z`,
        points: 20 + i,
        minutes: 30,
      })
    );
    const feed = [
      played[0]!,
      dnp('dnp-a', '2026-11-19T12:00:00.000Z', '0'),
      played[1]!,
      dnp('dnp-b', '2026-11-18T12:00:00.000Z', '00'),
      ...played.slice(2),
      log({ game_id: 'p10', start_time: '2026-11-09T00:00:00.000Z', points: 15, minutes: 28 }),
      log({ game_id: 'p11', start_time: '2026-11-08T00:00:00.000Z', points: 14, minutes: 27 }),
    ];
    const selected = selectPlayedModelGames(feed, { limit: 10 });
    expect(selected).toHaveLength(10);
    expect(selected.map((g) => g.game_id)).not.toContain('dnp-a');
    expect(selected.map((g) => g.game_id)).not.toContain('dnp-b');
    expect(selected.map((g) => g.game_id)).toContain('p10');
    expect(selected.map((g) => g.game_id)).toContain('p11');
  });

  it('keeps a legitimate zero-point played game in the window', () => {
    const selected = selectPlayedModelGames(
      [
        log({ game_id: 'zero', start_time: '2026-12-01T00:00:00.000Z', points: 0, minutes: 22 }),
        log({ game_id: 'scored', start_time: '2026-11-30T00:00:00.000Z', points: 18, minutes: 30 }),
      ],
      { limit: 5 }
    );
    expect(selected.map((g) => g.game_id)).toEqual(['zero', 'scored']);
  });

  it('agrees with player-page recentWindows on the same logs', () => {
    const games = [
      log({ game_id: 'a', start_time: '2026-12-02T00:00:00.000Z', points: 27, minutes: 31 }),
      dnp('dnp', '2026-11-22T00:00:00.000Z'),
      log({ game_id: 'b', start_time: '2026-11-19T00:00:00.000Z', points: 30, minutes: 33 }),
      log({ game_id: 'c', start_time: '2026-11-17T00:00:00.000Z', points: 24, minutes: 29 }),
    ];
    const model = selectPlayedModelGames(games, { limit: 5 });
    const page = recentWindows(
      games.map((g) => ({
        gameId: g.game_id,
        startTime: g.start_time,
        points: g.points,
        rebounds: g.rebounds,
        assists: g.assists,
        minutes: g.minutes,
        fieldGoalsAttempted: g.field_goals_attempted,
        threePointersMade: g.three_pointers_made,
        freeThrowsAttempted: g.free_throws_attempted,
      }))
    );
    expect(model.map((g) => g.game_id)).toEqual(page.last_5.game_ids);
    expect(model.reduce((s, g) => s + (g.points ?? 0), 0) / model.length).toBeCloseTo(
      page.last_5.avg_points as number,
      5
    );
  });

  it('excludes games after an as-of cutoff (no future leakage)', () => {
    const selected = selectPlayedModelGames(
      [
        log({ game_id: 'future', start_time: '2026-12-05T00:00:00.000Z', points: 40, minutes: 30 }),
        log({ game_id: 'past', start_time: '2026-11-20T00:00:00.000Z', points: 22, minutes: 30 }),
      ],
      { asOf: '2026-12-03T12:00:00.000Z', limit: 10 }
    );
    expect(selected.map((g) => g.game_id)).toEqual(['past']);
  });

  it('does not fabricate averages when the played sample is empty', async () => {
    mockSeasonStats.mockResolvedValue({ games_played: 5, avg_points: 20, total_3pm: 10 });
    mockGames.mockResolvedValue({
      games: [dnp('dnp', '2026-11-22T00:00:00.000Z')],
    });
    await expect(getPlayerPropModelInputs('15')).resolves.toBeNull();
    expect(mockGames).toHaveBeenCalledWith('15', '2026', MODEL_INPUT_FETCH_LIMIT);
  });

  it('discloses a short played sample without padding to ten', async () => {
    mockSeasonStats.mockResolvedValue({
      games_played: 4,
      avg_points: 20,
      avg_rebounds: 5,
      avg_assists: 4,
      total_3pm: 8,
    });
    mockGames.mockResolvedValue({
      games: [
        log({ game_id: '1', start_time: '2026-12-01T00:00:00.000Z', points: 20, minutes: 30 }),
        log({ game_id: '2', start_time: '2026-11-28T00:00:00.000Z', points: 22, minutes: 28 }),
        dnp('dnp', '2026-11-25T00:00:00.000Z', '0'),
      ],
    });
    const out = await getPlayerPropModelInputs('15');
    expect(out?.sampleGamesUsed).toBe(2);
    expect(out?.l10GameIds).toEqual(['1', '2']);
    expect(out?.ext.last5.pts).toBe(21);
    expect(out?.last10.pts).toBe(21);
  });

  it('does not treat a missing counting stat as zero in the average', async () => {
    mockSeasonStats.mockResolvedValue({
      games_played: 2,
      avg_points: 10,
      avg_rebounds: 4,
      avg_assists: 3,
      total_3pm: 2,
    });
    mockGames.mockResolvedValue({
      games: [
        log({
          game_id: 'missing-pts',
          start_time: '2026-12-01T00:00:00.000Z',
          points: null,
          minutes: 28,
          rebounds: 4,
          assists: 3,
          three_pointers_made: null,
          field_goals_attempted: 4,
        }),
        log({ game_id: 'scored', start_time: '2026-11-30T00:00:00.000Z', points: 10, minutes: 30 }),
      ],
    });
    const out = await getPlayerPropModelInputs('15');
    expect(out?.last10.pts).toBe(10);
    expect(out?.last10.pra).toBe(10 + 8 + 5);
  });

  it('keeps historical settlement push/null semantics separate from recent-form participation', () => {
    // Settlement uses exact threshold + box outcome; a DNP/null stat is not a loss via participation.
    expect(betWon('over', '20.5', null)).toBeNull();
    expect(betWon('over', '20.5', 20.5)).toBe(false); // push → false under research.v_prop_eval_units
    expect(betWon('over', '20.5', 21)).toBe(true);
    expect(betWon('under', '20.5', 20)).toBe(true);
  });
});
