import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readCurrentBoard } = vi.hoisted(() => ({ readCurrentBoard: vi.fn() }));
vi.mock('@/lib/props/s3-current-board/read', async (original) => ({
  ...(await original<typeof import('@/lib/props/s3-current-board/read')>()),
  readCurrentBoard,
}));

import {
  CARD_PROP_LINES_TTL_MS,
  createCardPropLinesLoader,
  loadCardPropLines,
  mainPointsLines,
  type ShareCardLines,
  type StoredCardLines,
} from '@/lib/props/card-prop-lines';
import { pointerKey } from '@/lib/props/s3-current-board/pointer';
import type { CurrentBoardStore } from '@/lib/props/s3-current-board/read';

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

describe('lines shared between server instances', () => {
  const NOW = new Date('2026-12-16T22:00:00.000Z');
  const board = { available: true, observedAt: '2026-12-16T21:45:00.000Z', rows: [row('draftkings', 9.5)] };
  const pointer = (over: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    gameId: '1',
    archiveKey: 'archive-a',
    manifestKey: 'manifest-a',
    pullRunId: 7,
    observedAt: '2026-12-16T21:45:00.000Z',
    controllerEnqueuedAt: '2026-12-16T21:44:00.000Z',
    gameStartTime: '2026-12-17T00:00:00.000Z',
    envelopeChecksum: 'env-a',
    manifestChecksum: 'man-a',
    previousArchiveKey: null,
    ...over,
  });
  const storeOf = (value: unknown) => ({
    get: vi.fn(async () => (value == null ? null : { body: Buffer.from(JSON.stringify(value)), metadata: {} })),
  });
  /** Keeps JSON text, as the real cache does, and nothing from a rejected compute. */
  function sharedCache() {
    const kept = new Map<string, string>();
    const share: ShareCardLines = async (key, compute) => {
      const id = JSON.stringify(key);
      if (!kept.has(id)) kept.set(id, JSON.stringify(await compute()));
      return JSON.parse(kept.get(id) as string) as StoredCardLines;
    };
    return { kept, share };
  }

  beforeEach(() => {
    readCurrentBoard.mockReset().mockResolvedValue(board);
  });

  it('reads one published board once, and gives a second instance the same lines', async () => {
    const { share } = sharedCache();
    const first = await loadCardPropLines(storeOf(pointer()), '1', NOW, share);
    const second = await loadCardPropLines(storeOf(pointer()), '1', NOW, share);
    expect(first).toEqual({ observedAt: board.observedAt, points: new Map([['1', 9.5]]) });
    expect(second).toEqual(first);
    expect(readCurrentBoard).toHaveBeenCalledTimes(1);
  });

  it('reads again as soon as the pointer names a new board', async () => {
    const { share } = sharedCache();
    await loadCardPropLines(storeOf(pointer()), '1', NOW, share);
    readCurrentBoard.mockResolvedValue({ ...board, observedAt: '2026-12-16T21:59:00.000Z', rows: [row('draftkings', 11.5)] });
    const next = pointer({ archiveKey: 'archive-b', envelopeChecksum: 'env-b', manifestChecksum: 'man-b', observedAt: '2026-12-16T21:59:00.000Z' });
    const lines = await loadCardPropLines(storeOf(next), '1', NOW, share);
    expect(lines).toEqual({ observedAt: '2026-12-16T21:59:00.000Z', points: new Map([['1', 11.5]]) });
  });

  it('verifies the board its key was made from', async () => {
    const { share } = sharedCache();
    const store = storeOf(pointer());
    await loadCardPropLines(store, '1', NOW, share);
    const pinned = readCurrentBoard.mock.calls[0][0].store as CurrentBoardStore;
    store.get.mockClear();
    const seen = await pinned.get(pointerKey('1'));
    expect(JSON.parse(String(seen?.body)).archiveKey).toBe('archive-a');
    expect(store.get).not.toHaveBeenCalled();
  });

  it('does not store a board that failed verification', async () => {
    const { kept, share } = sharedCache();
    readCurrentBoard.mockResolvedValueOnce({ available: false });
    await expect(loadCardPropLines(storeOf(pointer()), '1', NOW, share)).rejects.toThrow('board not available');
    expect(kept.size).toBe(0);
    expect((await loadCardPropLines(storeOf(pointer()), '1', NOW, share))?.points.get('1')).toBe(9.5);
  });

  it('gives no lines after tip, for another game, or without a pointer', async () => {
    const { share } = sharedCache();
    await loadCardPropLines(storeOf(pointer()), '1', NOW, share);
    expect(await loadCardPropLines(storeOf(pointer()), '1', new Date('2026-12-17T00:00:00.000Z'), share)).toBeNull();
    expect(await loadCardPropLines(storeOf(pointer({ gameId: '2' })), '1', NOW, share)).toBeNull();
    expect(await loadCardPropLines(storeOf(null), '1', NOW, share)).toBeNull();
  });
});
