import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock('@/lib/db', () => ({
  query: (...args: unknown[]) => query(...args),
}));

import { runPaperSettlement } from '@/lib/betting/paper-settle-runner';

const openBet = {
  id: 'bet-1',
  user_id: '11111111-1111-1111-1111-111111111111',
  game_id: '940001',
  player_id: '17',
  prop_type: 'points',
  market_type: 'over_under',
  side: 'over',
  line_value: '20.5',
  odds_american: -110,
  stake_units: '1',
  pts: 22,
  reb: 5,
  ast: 4,
  threes: 2,
  pra: 31,
  pa: 26,
  pr: 27,
  ra: 9,
};

describe('paper settlement preservation', () => {
  beforeEach(() => {
    query.mockReset();
  });

  it('settles a preserved line and reports an ambiguous clock separately', async () => {
    query.mockImplementation(async (sql: string) => (String(sql).includes('UPDATE') ? [] : [openBet]));
    const settled = await runPaperSettlement({
      userId: openBet.user_id,
      confirmPreservedLine: async () => 'preserved',
    });
    expect(settled.settled).toBe(1);
    expect(settled.skippedAmbiguous).toBe(0);

    query.mockClear();
    query.mockImplementation(async () => [openBet]);
    const ambiguous = await runPaperSettlement({
      userId: openBet.user_id,
      confirmPreservedLine: async () => 'ambiguous',
    });
    expect(ambiguous.settled).toBe(0);
    expect(ambiguous.skippedUnreconciled).toBe(1);
    expect(ambiguous.skippedAmbiguous).toBe(1);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
