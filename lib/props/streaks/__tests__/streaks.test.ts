import { describe, expect, it } from 'vitest';
import { contextLine, explorerHref } from '../client';
import { LATEST_BOX_SQL, STREAK_GAMES_SQL, STREAK_INJURIES_SQL, STREAK_LOGS_SQL, loadPropStreaks, type StreakLines } from '../load';
import { mainMarketLines, measureStreak, rankStreaks, sortStreaks, type MarketLine, type PropStreak, type StreakLog } from '../streaks';

const DATE = '2026-12-27';
const NOW = new Date('2026-12-27T18:00:00Z');

function quote(book: string, line: number, odds: number, implied: number, over: Record<string, unknown> = {}) {
  return { playerId: '1', propType: 'points', marketType: 'over_under', side: 'over', line, sportsbook: book, oddsAmerican: odds, impliedProbability: implied, ...over };
}

/** Newest first, one game a day ending the day before the slate. */
function logs(values: Array<number | null>, minutes = 30): StreakLog[] {
  return values.map((points, index) => ({
    gameId: `g${index}`,
    date: new Date(Date.parse('2026-12-26T00:00:00Z') - index * 86_400_000).toISOString().slice(0, 10),
    teamId: '10', opponent: 'BOS', home: true, minutes, points, rebounds: 5, assists: 5, threes: 2,
  }));
}

describe('mainMarketLines', () => {
  it('uses the main line, not alternates, and the best over price at that line', () => {
    const lines = mainMarketLines([
      quote('draftkings', 24.5, -115, 0.53), quote('draftkings', 19.5, -400, 0.8),
      quote('fanduel', 24.5, 100, 0.5), quote('betmgm', 25.5, 110, 0.48),
      quote('fanduel', 30, 500, 0.17, { marketType: 'milestone' }), quote('fanduel', 24.5, 300, 0.25, { side: 'under' }),
      quote('fanduel', 1.5, 100, 0.5, { propType: 'steals' }),
    ]);
    expect(lines).toEqual([{ playerId: '1', market: 'points', line: 24.5, books: 2, best: { odds: 100, book: 'fanduel' } }]);
  });
});

describe('measureStreak', () => {
  it('counts the whole run and keeps the earlier games apart', () => {
    const run = measureStreak(logs([30, 28, 26, 25, 27, 29, 20, 26, 18, 19, 22, 21, 20, 24]), 'points', 24.5);
    expect(run).toMatchObject({ streak: 6, season: { overs: 7, games: 14 }, earlier: { overs: 1, games: 8 }, verdict: 'new' });
    expect(run?.recent.map((game) => game.value)).toEqual([30, 28, 26, 25, 27, 29, 20, 26, 18, 19]);
  });
  it('is not a streak when the last game missed, a push lands on the line, or only four games exist', () => {
    expect(measureStreak(logs([20, 30, 30, 30, 30, 30]), 'points', 24.5)).toBeNull();
    expect(measureStreak(logs([30, 30, 25, 30, 30, 30]), 'points', 25)).toBeNull();
    expect(measureStreak(logs([30, 30, 30, 30]), 'points', 24.5)).toBeNull();
  });
  it('does not count past a game with a missing stat', () => {
    expect(measureStreak(logs([30, 30, null, 30, 30, 30]), 'points', 24.5)).toBeNull();
    expect(measureStreak(logs([30, 30, 30, 30, 30, null, 30]), 'points', 24.5)?.season.games).toBe(5);
  });
});

describe('rankStreaks', () => {
  const make = (id: string, market: string, overs: number, games: number, streak = 5) =>
    ({ player_id: id, player: id, market, streak, season: { overs, games, average: 0 } }) as unknown as PropStreak;
  it('lists each player once for their longest run, longest first', () => {
    const ranked = rankStreaks([make('a', 'points', 9, 10, 9), make('b', 'points', 26, 28), make('b', 'assists', 15, 28, 7), make('c', 'points', 8, 28)]);
    expect(ranked.map((row) => `${row.player_id}:${row.market}`)).toEqual(['a:points', 'b:assists', 'c:points']);
  });
  it('can put a season-long record above a hot week', () => {
    const sorted = sortStreaks([make('a', 'points', 9, 10, 9), make('b', 'points', 26, 28)], 'consistent');
    expect(sorted.map((row) => row.player_id)).toEqual(['b', 'a']);
  });
});

describe('loadPropStreaks', () => {
  const line: MarketLine = { playerId: '1', market: 'points', line: 24.5, books: 3, best: { odds: -110, book: 'fanduel' } };
  const row = (log: StreakLog, extra: Record<string, unknown> = {}) => ({
    player_id: '1', full_name: 'Test Player', team_id: log.teamId, game_id: log.gameId, et_date: log.date, home: log.home, opponent: log.opponent,
    minutes: '30:00', points: log.points, rebounds: 5, assists: 5, three_pointers_made: 2, field_goals_attempted: 15, free_throws_attempted: 4, ...extra,
  });
  const run = (input: { lines?: MarketLine[]; rows?: Record<string, unknown>[]; box?: boolean; injuries?: Record<string, unknown>[]; board?: () => Promise<StreakLines | null> } = {}) =>
    loadPropStreaks({
      date: DATE, now: NOW, env: { INJURY_SERVING_ENABLED: '1' },
      loadLines: input.board ?? (async () => ({ observedAt: '2026-12-27T17:00:00Z', lines: input.lines ?? [line] })),
      query: async (sql) => {
        if (sql === STREAK_GAMES_SQL) return [{ game_id: '99', season: '2026', start_time: '2026-12-28T00:00:00Z', home_team_id: '10', away_team_id: '20', home_abbr: 'DAL', away_abbr: 'BKN' }];
        if (sql === STREAK_LOGS_SQL) return input.rows ?? logs([30, 28, 26, 25, 27]).map((log) => row(log));
        if (sql === LATEST_BOX_SQL) return [{ team_id: '10', has_box: input.box ?? true }, { team_id: '20', has_box: true }];
        if (sql === STREAK_INJURIES_SQL) return input.injuries ?? [];
        throw new Error('unexpected query');
      },
    });

  it('returns the player with tonight’s matchup', async () => {
    const result = await run();
    expect(result.streaks[0]).toMatchObject({ player: 'Test Player', team: 'DAL', opponent: 'BKN', home: true, streak: 5, questionable: false });
    expect(result.games).toEqual({ scheduled: 1, with_lines: 1 });
  });
  it('skips DNP rows instead of ending the run on them', async () => {
    const [first, ...rest] = logs([0, 30, 28, 26, 25, 27]);
    const dnp = row(first, { minutes: '0', points: 0, rebounds: 0, assists: 0, three_pointers_made: 0, field_goals_attempted: 0, free_throws_attempted: 0 });
    expect((await run({ rows: [dnp, ...rest.map((log) => row(log))] })).streaks[0]?.streak).toBe(5);
  });
  it.each([
    ['the last box score is missing', { box: false }],
    ['one book posts the line', { lines: [{ ...line, books: 1 }] }],
    ['the over is near-certain', { lines: [{ ...line, best: { odds: -450, book: 'fanduel' } }] }],
    ['the player is out', { injuries: [{ player_id: '1', status: 'Out - knee', snapshot_at: '2026-12-27T16:00:00Z' }] }],
    ['the player last played for another team', { rows: logs([30, 28, 26, 25, 27]).map((log) => row(log, { team_id: '77' })) }],
    ['the player has not played in weeks', { rows: logs([30, 28, 26, 25, 27]).map((log, i) => row(log, { et_date: `2026-12-0${5 - i}` })) }],
  ])('leaves the player out when %s', async (_name, input) => {
    expect((await run(input)).streaks).toEqual([]);
  });
  it('flags a questionable player and survives an unreadable board', async () => {
    expect((await run({ injuries: [{ player_id: '1', status: 'Questionable', snapshot_at: '2026-12-27T16:00:00Z' }] })).streaks[0].questionable).toBe(true);
    expect(await run({ board: async () => { throw new Error('s3'); } })).toEqual({ streaks: [], games: { scheduled: 1, with_lines: 0 }, lines_at: null });
  });
});

describe('copy', () => {
  const base = { player: 'A B', game_id: '9', market: 'points', minutes: null, earlier: { overs: 5, games: 22 }, verdict: 'new' } as unknown as PropStreak;
  it('states the record before the run, and minutes only for a clear role change', () => {
    expect(contextLine(base)).toBe('New for this player: cleared this line in just 5 of 22 games before the run.');
    expect(contextLine({ ...base, minutes: { last5: 35, earlier: 28.2 } })).toMatch(/Playing 7 more minutes a game/);
    expect(contextLine({ ...base, minutes: { last5: 30, earlier: 28 } })).not.toMatch(/minutes/);
  });
  it('links to the exact prop', () => {
    expect(explorerHref(base, DATE)).toBe('/betting/props-explorer?date=2026-12-27&game_id=9&player_name=A+B&prop_type=points&side=over');
  });
});
