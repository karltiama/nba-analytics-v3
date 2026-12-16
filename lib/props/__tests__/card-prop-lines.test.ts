import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readCurrentBoard } = vi.hoisted(() => ({ readCurrentBoard: vi.fn() }));
vi.mock('@/lib/props/s3-current-board/read', () => ({ readCurrentBoard }));

import { CARD_PROP_LINES_TTL_MS, createCardPropLinesLoader, mainPointsLines } from '@/lib/props/card-prop-lines';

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

describe('kept card lines', () => {
  const at = (ms: number) => new Date(Date.parse('2026-12-16T22:00:00.000Z') + ms);
  const board = { available: true, observedAt: '2026-12-16T21:45:00.000Z', rows: [row('draftkings', 9.5)] };

  beforeEach(() => {
    readCurrentBoard.mockReset().mockResolvedValue(board);
  });

  it('reads a game once inside two minutes, then again, on one store', async () => {
    const open = vi.fn(() => ({ get: vi.fn() }));
    const load = createCardPropLinesLoader(open);
    const [first] = await Promise.all([load('1', at(0)), load('1', at(0))]);
    expect(first?.points.get('1')).toBe(9.5);
    await load('1', at(CARD_PROP_LINES_TTL_MS - 1));
    expect(readCurrentBoard).toHaveBeenCalledTimes(1);
    await load('2', at(0));
    await load('1', at(CARD_PROP_LINES_TTL_MS));
    expect(readCurrentBoard).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not keep a missing board or a failure', async () => {
    const load = createCardPropLinesLoader(() => ({ get: vi.fn() }));
    readCurrentBoard.mockResolvedValueOnce({ available: false }).mockRejectedValueOnce(new Error('s3 down'));
    expect(await load('1', at(0))).toBeNull();
    await expect(load('1', at(1))).rejects.toThrow('s3 down');
    expect((await load('1', at(2)))?.points.get('1')).toBe(9.5);
  });

  it('returns nothing when the S3 source is off', async () => {
    expect(await createCardPropLinesLoader(() => undefined)('1', at(0))).toBeNull();
    expect(readCurrentBoard).not.toHaveBeenCalled();
  });
});
