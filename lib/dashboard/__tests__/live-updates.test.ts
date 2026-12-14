import { describe, expect, it } from 'vitest';
import {
  averageRecentMinutes,
  buildInjuryUpdates,
  buildLineUpdates,
  formatSpread,
  injuryStatusLabel,
  isNewUpdate,
  liveUpdatesFromResponse,
  mergeLiveUpdates,
  type InjuryHistoryRow,
  type OddsHistoryRow,
  type SlateGameRow,
} from '@/lib/dashboard/live-updates';

const games: SlateGameRow[] = [
  { game_id: 'g1', home_team_id: 'chi', away_team_id: 'bkn', home_abbr: 'CHI', away_abbr: 'BKN' },
  { game_id: 'g2', home_team_id: 'tor', away_team_id: 'cha', home_abbr: 'TOR', away_abbr: 'CHA' },
];

function injury(overrides: Partial<InjuryHistoryRow>): InjuryHistoryRow {
  return {
    id: '1',
    player_id: 'p1',
    full_name: 'Kawhi Leonard',
    team_id: 'tor',
    status: 'Questionable',
    prev_status: 'Out',
    has_prev: true,
    description: 'Right knee',
    snapshot_at: '2026-12-14T21:30:00.000Z',
    ...overrides,
  };
}

function odds(overrides: Partial<OddsHistoryRow>): OddsHistoryRow {
  return {
    game_id: 'g1',
    snapshot_at: '2026-12-14T21:38:00.000Z',
    home_spread: '-3.5',
    total: '224.5',
    home_moneyline: -152,
    away_moneyline: 130,
    prev_home_spread: '-1.5',
    prev_total: '226.5',
    prev_home_moneyline: -125,
    prev_away_moneyline: 106,
    ...overrides,
  };
}

describe('injuryStatusLabel', () => {
  it('normalizes provider statuses and treats removal as not listed', () => {
    expect(injuryStatusLabel('Out - knee')).toBe('Out');
    expect(injuryStatusLabel('Day-To-Day')).toBe('Day-to-day');
    expect(injuryStatusLabel('RemovedFromReport')).toBeNull();
    expect(injuryStatusLabel(null)).toBeNull();
  });
});

describe('buildInjuryUpdates', () => {
  it('describes a status change with the team and reason', () => {
    const [update] = buildInjuryUpdates([injury({})], games);
    expect(update).toMatchObject({
      kind: 'injury',
      tone: 'questionable',
      gameId: 'g2',
      gameLabel: 'CHA @ TOR',
      title: 'Kawhi Leonard: Out → Questionable',
      detail: 'TOR · Right knee',
    });
  });

  it('handles a new listing and a removal from the report', () => {
    const [added, removed] = buildInjuryUpdates(
      [
        injury({ id: '2', status: 'Out', prev_status: null, has_prev: false }),
        injury({ id: '3', player_id: 'p2', status: 'RemovedFromReport', prev_status: 'Questionable' }),
      ],
      games
    );
    expect(added.title).toBe('Kawhi Leonard: listed Out');
    expect(added.tone).toBe('out');
    expect(removed.title).toBe('Kawhi Leonard: off the injury report');
    expect(removed.tone).toBe('available');
    expect(removed.detail).toBe('TOR');
  });

  it('merges back-and-forth changes for one player into one line at the latest time', () => {
    const updates = buildInjuryUpdates(
      [
        injury({ id: '5', player_id: 'p9', full_name: 'Leonard Miller', team_id: 'chi', status: 'Doubtful', prev_status: 'Out', snapshot_at: '2026-12-14T16:00:00.000Z' }),
        injury({ id: '6', player_id: 'p9', full_name: 'Leonard Miller', team_id: 'chi', status: 'Out', prev_status: 'Doubtful', snapshot_at: '2026-12-14T20:00:00.000Z' }),
      ],
      games
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      id: 'injury-6',
      title: 'Leonard Miller: Out → Doubtful → Out',
      tone: 'out',
      at: '2026-12-14T20:00:00.000Z',
    });
  });

  it('drops G League entries and tags players outside the rotation', () => {
    const minutes = averageRecentMinutes([
      { player_id: 'starter', minutes: '32:10' },
      { player_id: 'starter', minutes: '28:00' },
      { player_id: 'bench', minutes: '6:30' },
      { player_id: 'bench', minutes: '0:00' },
    ]);
    const updates = buildInjuryUpdates(
      [
        injury({ id: '7', player_id: 'starter', full_name: 'Starter One' }),
        injury({ id: '8', player_id: 'bench', full_name: 'Bench Guy' }),
        injury({ id: '9', player_id: 'gl', full_name: 'Two Way', status: 'Out', prev_status: null, has_prev: false, description: 'G League - Two-Way' }),
      ],
      games,
      minutes
    );
    expect(updates.map((u) => [u.title.split(':')[0], u.rotation])).toEqual([
      ['Starter One', true],
      ['Bench Guy', false],
    ]);
    expect(minutes.get('bench')).toBe(6.5);
  });

  it('skips description-only edits, collection gaps and teams not on the slate', () => {
    const updates = buildInjuryUpdates(
      [
        injury({ player_id: 'a', status: 'Out', prev_status: 'Out' }),
        injury({ player_id: 'b', status: 'AbsentAfterCollectionGap' }),
        injury({ player_id: 'c', status: 'Out', prev_status: 'AbsentAfterCollectionGap' }),
        injury({ player_id: 'd', team_id: 'min' }),
      ],
      games
    );
    expect(updates).toEqual([]);
  });
});

describe('buildLineUpdates', () => {
  it('reads the spread from the favored side and adds the total as detail', () => {
    const [update] = buildLineUpdates([odds({})], games);
    expect(update).toMatchObject({
      kind: 'line',
      gameLabel: 'BKN @ CHI',
      title: 'CHI spread −1.5 → −3.5',
      detail: 'Total 226.5 → 224.5 · DraftKings',
    });
  });

  it('uses the away side when the away team is favored', () => {
    const [update] = buildLineUpdates([odds({ home_spread: 2.5, prev_home_spread: 1, total: 224.5, prev_total: 224.5 })], games);
    expect(update.title).toBe('BKN spread −1 → −2.5');
    expect(update.detail).toBe('DraftKings');
  });

  it('reports a moneyline move only when spread and total held and it is large enough', () => {
    const held = { home_spread: -1.5, prev_home_spread: -1.5, total: 226.5, prev_total: 226.5 };
    expect(buildLineUpdates([odds({ ...held, home_moneyline: -130, prev_home_moneyline: -125 })], games)).toEqual([]);
    const [big] = buildLineUpdates([odds({ ...held, home_moneyline: -150, prev_home_moneyline: -125 })], games);
    expect(big.title).toBe('CHI moneyline −125 → −150');
  });
});

describe('merge and freshness', () => {
  it('sorts newest first', () => {
    const merged = mergeLiveUpdates(buildInjuryUpdates([injury({})], games), buildLineUpdates([odds({})], games));
    expect(merged.map((u) => u.kind)).toEqual(['line', 'injury']);
  });

  it('marks updates from the last hour as new', () => {
    const now = new Date('2026-12-14T22:00:00.000Z');
    expect(isNewUpdate({ at: '2026-12-14T21:30:00.000Z' }, now)).toBe(true);
    expect(isNewUpdate({ at: '2026-12-14T20:30:00.000Z' }, now)).toBe(false);
  });

  it('formats spreads with a true minus sign and PK', () => {
    expect(formatSpread(-3.5)).toBe('−3.5');
    expect(formatSpread(2)).toBe('+2');
    expect(formatSpread(0)).toBe('PK');
  });
});

describe('liveUpdatesFromResponse', () => {
  it('keeps valid items and drops malformed ones', () => {
    const [good] = buildLineUpdates([odds({})], games);
    const parsed = liveUpdatesFromResponse(true, {
      date: '2026-12-14',
      asOf: '2026-12-14T21:41:00.000Z',
      updates: [good, { id: 'x', kind: 'other' }, null],
    });
    expect(parsed?.updates).toEqual([good]);
    expect(good.rotation).toBe(true);
    expect(liveUpdatesFromResponse(false, {})).toBeNull();
  });
});
