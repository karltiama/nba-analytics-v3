import { describe, expect, it } from 'vitest';
import { mainPointsLines } from '@/lib/props/card-prop-lines';

const row = (sportsbook: string, line: number, over: Record<string, unknown> = {}) => ({
  playerId: '1',
  propType: 'points',
  marketType: 'over_under',
  side: 'over',
  line,
  sportsbook,
  ...over,
});

describe('card points line', () => {
  it('takes the line most books have, not an alternate', () => {
    expect(mainPointsLines([row('draftkings', 9.5), row('fanduel', 9.5), row('draftkings', 14.5)]).get('1')).toBe(9.5);
  });

  it('ignores other markets and leaves a player without a points line out', () => {
    const rows = [row('draftkings', 6.5, { propType: 'rebounds' }), row('draftkings', 10, { marketType: 'milestone' })];
    expect(mainPointsLines(rows).size).toBe(0);
  });
});
