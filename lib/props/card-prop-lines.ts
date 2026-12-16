/**
 * Main points line per player for one game's card, from the verified current board.
 * One number per player: the line most books have. Prices and best-book detail stay in Props Explorer.
 */
import { readCurrentBoard, type CurrentBoardRow, type CurrentBoardStore } from '@/lib/props/s3-current-board/read';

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

export async function loadCardPropLines(
  store: CurrentBoardStore,
  gameId: string,
  now: Date
): Promise<{ observedAt: string; points: Map<string, number> } | null> {
  const board = await readCurrentBoard({ store, gameId, now: now.toISOString(), includeStale: true });
  return board.available ? { observedAt: board.observedAt, points: mainPointsLines(board.rows) } : null;
}
