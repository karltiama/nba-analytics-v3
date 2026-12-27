/**
 * Main points line per player for one game's card, from the verified current board.
 * One number per player: the line most books have. Prices and best-book detail stay in Props Explorer.
 */
import {
  BOARD_DIGEST_TTL_MS,
  createBoardDigestLoader,
  loadBoardDigest,
  type BoardDigestSpec,
  type ShareBoardDigest,
} from '@/lib/props/board-digest';
import type { CurrentBoardRow, CurrentBoardStore } from '@/lib/props/s3-current-board/read';

export function mainPointsLines(rows: Pick<CurrentBoardRow, 'playerId' | 'propType' | 'marketType' | 'side' | 'line' | 'sportsbook'>[]): Map<string, number> {
  const books = new Map<string, Map<number, Set<string>>>();
  for (const row of rows) {
    if (row.propType !== 'points' || row.marketType !== 'over_under' || row.side !== 'over' || row.line == null) continue;
    const lines = books.get(row.playerId) ?? new Map<number, Set<string>>();
    const at = lines.get(row.line) ?? new Set<string>();
    at.add(row.sportsbook);
    lines.set(row.line, at);
    books.set(row.playerId, lines);
  }
  return new Map(
    [...books].map(([playerId, lines]) => [playerId, [...lines].sort((a, b) => b[1].size - a[1].size || a[0] - b[0])[0][0]])
  );
}

/** Bump when mainPointsLines changes, so lines worked out by the old rule are not reused. */
export const CARD_PROP_LINES_VERSION = 'v1';

/** One verified board's lines as plain JSON, for a cache that server instances share. */
export type StoredCardLines = { observedAt: string; points: Array<[playerId: string, line: number]> };

/** Same two-minute hold as every other board digest. */
export const CARD_PROP_LINES_TTL_MS = BOARD_DIGEST_TTL_MS;

export type ShareCardLines = ShareBoardDigest<StoredCardLines>;

export type CardPropLines = { observedAt: string; points: Map<string, number> };

const SPEC: BoardDigestSpec<StoredCardLines> = {
  version: CARD_PROP_LINES_VERSION,
  digest: (board) => ({ observedAt: board.observedAt, points: [...mainPointsLines(board.rows)] }),
};

function toLines(stored: StoredCardLines | null): CardPropLines | null {
  return stored ? { observedAt: stored.observedAt, points: new Map(stored.points) } : null;
}

export function createCardPropLinesLoader(
  openStore: () => CurrentBoardStore | undefined,
  share?: ShareCardLines
): (gameId: string, now: Date) => Promise<CardPropLines | null> {
  const load = createBoardDigestLoader(openStore, SPEC, share);
  return async (gameId, now) => toLines(await load(gameId, now));
}

export async function loadCardPropLines(
  store: CurrentBoardStore,
  gameId: string,
  now: Date,
  share?: ShareCardLines
): Promise<CardPropLines | null> {
  return toLines(await loadBoardDigest(store, SPEC, gameId, now, share));
}
