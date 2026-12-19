import { describe, expect, it } from 'vitest';
import {
  affectedTeammates,
  buildStory,
  lineMove,
  type LinePoint,
  type StoryAbsence,
  type StorySide,
  type TeamLog,
} from '@/lib/scoreboard/card-context/story';

const NOW = new Date('2026-12-16T22:30:00.000Z'); // 5:30 PM ET

function side(over: Partial<StorySide> = {}): StorySide {
  return {
    abbr: 'SAS',
    nickname: 'Spurs',
    absences: [],
    form: { wins: 3, losses: 2 },
    ranks: { offense: 12, defense: 14, offensiveRating: 112, defensiveRating: 111 },
    backToBack: false,
    ...over,
  };
}
const home = (over: Partial<StorySide> = {}) => side({ abbr: 'TOR', nickname: 'Raptors', ...over });

function absence(over: Partial<StoryAbsence> = {}): StoryAbsence {
  return {
    playerId: 'curry',
    name: 'Curry',
    status: 'Out',
    ppg: 29.43,
    mpg: 30,
    games: 14,
    since: '2026-12-16T22:00:00.000Z',
    previous: 'Q',
    previousSince: '2026-12-16T18:00:00.000Z',
    ...over,
  };
}

function line(...points: Array<[string, number | null, number | null]>): LinePoint[] {
  return points.map(([at, homeSpread, total]) => ({ at: `2026-12-16T${at}:00.000Z`, homeSpread, total }));
}

const story = (away: StorySide, homeSide: StorySide, path: LinePoint[] = []) =>
  buildStory({ away, home: homeSide, line: path, now: NOW });

describe('pregame story rules', () => {
  it('leads with a line flip, then adds the next fact', () => {
    const path = line(['14:00', 1.5, 219.5], ['17:00', -1.5, 219.5], ['19:15', -3.5, 217.5], ['21:00', -3.5, 217.5]);
    const result = story(side({ absences: [absence({ name: 'Wembanyama', status: 'Q', ppg: 32.4 })] }), home(), path);
    expect(result.kind).toBe('flip');
    expect(result.headline).toBe('The line flipped to the Raptors');
    expect(result.detail).toBe(
      'Spurs −1.5 at 9 AM, Raptors −3.5 by 2:15 PM. Wembanyama, at 32.4 points a game, is questionable.'
    );
  });

  it('does not call a one-point change of favorite a flip', () => {
    expect(story(side(), home(), line(['14:00', 0.5, 220], ['17:00', -0.5, 220])).kind).toBe('plain');
  });

  it('leads with a star ruled out today and says how the listing changed', () => {
    const result = story(side({ absences: [absence()] }), home());
    expect(result).toMatchObject({ kind: 'out', headline: 'Curry is out', playerId: 'curry' });
    expect(result.detail).toBe('Curry averages 29.4 points. Questionable at 1 PM, out by 5 PM.');
  });

  it('calls an old absence still out, below a rank matchup', () => {
    const old = absence({ since: '2026-12-01T22:00:00.000Z' });
    expect(story(side({ absences: [old] }), home())).toMatchObject({ kind: 'still_out', headline: 'Curry is still out' });
    const clash = story(
      side({ absences: [old], ranks: { offense: 4, defense: 9, offensiveRating: 115.8, defensiveRating: 110 } }),
      home({ ranks: { offense: 8, defense: 2, offensiveRating: 113, defensiveRating: 105.2 } })
    );
    expect(clash).toMatchObject({ kind: 'rank', headline: 'No. 4 offense vs No. 2 defense' });
    expect(clash.detail).toContain('The Spurs score 115.8 per 100 possessions. The Raptors allow 105.2.');
  });

  it('ignores small samples and role players for the headline', () => {
    expect(story(side({ absences: [absence({ games: 4 })] }), home()).kind).toBe('plain');
    expect(story(side({ absences: [absence({ ppg: 17.9 })] }), home()).kind).toBe('plain');
  });

  it('reports large moves with numbers', () => {
    expect(story(side(), home(), line(['14:00', -4.5, 230], ['17:00', -2, 230])).headline).toBe(
      'The line moved 2.5 points toward the Spurs'
    );
    expect(story(side(), home(), line(['14:00', -4.5, 233.5], ['17:00', -4.5, 228.5])).headline).toBe('The total dropped 5 points');
  });

  it('always has a headline, and never repeats a streak in the detail', () => {
    expect(story(side({ ranks: null, form: null }), home({ ranks: null, form: null }))).toMatchObject({
      kind: 'plain',
      headline: 'Spurs at Raptors',
    });
    expect(story(side({ form: { wins: 5, losses: 0 } }), home())).toMatchObject({
      headline: 'The Spurs have won five straight',
      detail: 'They rank No. 12 on offense and No. 14 on defense this season.',
    });
  });

  it('never words a story as a pick or a cause', () => {
    const path = line(['14:00', 1.5, 225], ['17:00', -3.5, 215]);
    const all = [story(side({ absences: [absence()] }), home(), path), story(side(), home({ backToBack: true }))];
    for (const { headline, detail } of all) {
      expect(`${headline} ${detail}`).not.toMatch(/because|due to|should|\btake\b|\bbet\b|lean|edge|value|expect/i);
    }
  });

  it('finds when the current number was first reached', () => {
    expect(lineMove(line(['14:00', -3, null], ['15:00', -4, null], ['16:00', -3, null], ['17:00', -4, null], ['18:00', -4, null]), 'homeSpread')).toEqual({
      open: -3,
      openAt: '2026-12-16T14:00:00.000Z',
      now: -4,
      nowAt: '2026-12-16T17:00:00.000Z',
    });
  });
});

describe('props affected sample gate', () => {
  /** `withGames` games with the star, then `withoutGames` without. One teammate goes 14 → 21 minutes. */
  function sample(withGames: number, withoutGames: number, mate: Partial<{ on: number; off: number }> = {}) {
    const gameIds = Array.from({ length: withGames + withoutGames }, (_, i) => `g${i}`);
    const logs: TeamLog[] = gameIds.flatMap((gameId, i) => {
      const on = i < withGames;
      const rows: TeamLog[] = [];
      if (on) rows.push({ gameId, playerId: 'curry', name: 'Curry', minutes: 30, points: 29 });
      const index = on ? i : i - withGames;
      if (index < (on ? mate.on ?? Infinity : mate.off ?? Infinity)) {
        rows.push({ gameId, playerId: 'bassey', name: 'Bassey', minutes: on ? 14 : 21, points: on ? 8 : 10 });
      }
      return rows;
    });
    return { gameIds, logs };
  }
  const run = (data: { gameIds: string[]; logs: TeamLog[] }, over: Partial<StoryAbsence> = {}, unavailable: string[] = []) =>
    affectedTeammates({ absent: absence(over), ...data, unavailable: new Set(unavailable) });

  it('shows a teammate at exactly 8 games on both sides', () => {
    expect(run(sample(8, 8))?.rows).toEqual([
      { playerId: 'bassey', name: 'Bassey', minutes: [14, 21], points: [8, 10], games: [8, 8] },
    ]);
  });

  it('shows nothing at 7 games on either side', () => {
    expect(run(sample(7, 12))).toBeNull();
    expect(run(sample(12, 7))).toBeNull();
  });

  it('holds each teammate to the same 8 games', () => {
    expect(run(sample(12, 12, { off: 7 }))).toBeNull();
    expect(run(sample(12, 12, { on: 7 }))).toBeNull();
  });

  it('does not count games before the first appearance as games without', () => {
    const { gameIds, logs } = sample(10, 4);
    const early = Array.from({ length: 10 }, (_, i) => `early${i}`);
    expect(run({ gameIds: [...early, ...gameIds], logs })).toBeNull();
  });

  it('skips questionable players, bench absences, and teammates who are out too', () => {
    expect(run(sample(10, 10), { status: 'Q' })).toBeNull();
    expect(run(sample(10, 10), { mpg: 24.9 })).toBeNull();
    expect(run(sample(10, 10), {}, ['bassey'])).toBeNull();
  });
});
