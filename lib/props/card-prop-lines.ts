/**
 * Main points line per player for one game's card, from the verified current board.
 * One number per player: the line most books have. Prices and best-book detail stay in Props Explorer.
 */
import { parsePointer, readCurrentBoard, type CurrentBoardRow, type CurrentBoardStore } from '@/lib/props/s3-current-board/read';
import { isCurrentBoardGameId, pointerKey } from '@/lib/props/s3-current-board/pointer';
import { VerifiedSnapshotCache, type SnapshotLoad, type VerifiedSnapshot } from '@/lib/props/s3-current-board/snapshot-cache';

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

/**
 * Returns the value stored under `key`, or runs `compute` and stores it. A rejection is not stored.
 * The key names one immutable board, so a stored value never goes out of date.
 */
export type ShareCardLines = (key: string[], compute: () => Promise<StoredCardLines>) => Promise<StoredCardLines>;

export type CardPropLines = { observedAt: string; points: Map<string, number> };

/** Boards are pulled a few times a day, and the card shows when its lines were captured. */
export const CARD_PROP_LINES_TTL_MS = 2 * 60_000;

/**
 * Hands the verified board straight to the reader. The shared cache deep-copies a whole board three
 * times to keep it, which costs more than the read, and the card keeps only one number per player.
 */
class UnkeptSnapshots extends VerifiedSnapshotCache {
  constructor() {
    super(0);
  }

  override async load(
    _archiveKey: string,
    _envelopeChecksum: string,
    loader: () => Promise<VerifiedSnapshot | null>
  ): Promise<SnapshotLoad> {
    return { snapshot: await loader(), outcome: 'miss' };
  }
}

const UNKEPT = new UnkeptSnapshots();

/**
 * Keeps each game's lines for two minutes, and one store (one S3 connection and credential) per process.
 * A failed or empty read is not kept.
 */
export function createCardPropLinesLoader(
  openStore: () => CurrentBoardStore | undefined,
  share?: ShareCardLines
): (gameId: string, now: Date) => Promise<CardPropLines | null> {
  let store: CurrentBoardStore | undefined;
  const kept = new Map<string, { at: number; lines: Promise<CardPropLines | null> }>();
  return (gameId, now) => {
    const at = now.getTime();
    for (const [id, entry] of kept) if (at - entry.at >= CARD_PROP_LINES_TTL_MS) kept.delete(id);
    const found = kept.get(gameId);
    if (found) return found.lines;
    store ??= openStore();
    if (!store) return Promise.resolve(null);
    const lines = loadCardPropLines(store, gameId, now, share);
    const entry = { at, lines };
    kept.set(gameId, entry);
    const drop = () => {
      if (kept.get(gameId) === entry) kept.delete(gameId);
    };
    lines.then((value) => value ?? drop(), drop);
    return lines;
  };
}

async function readVerifiedLines(store: CurrentBoardStore, gameId: string, now: Date): Promise<CardPropLines | null> {
  const board = await readCurrentBoard({ store, gameId, now: now.toISOString(), includeStale: true, cache: UNKEPT });
  return board.available
    ? { observedAt: board.observedAt, points: mainPointsLines(board.rows) }
    : null;
}

/**
 * With `share`, only the small pointer is read every time. The board it names is read and verified
 * once, and every later reader of the same board gets the stored lines.
 */
export async function loadCardPropLines(
  store: CurrentBoardStore,
  gameId: string,
  now: Date,
  share?: ShareCardLines
): Promise<CardPropLines | null> {
  if (!share) return readVerifiedLines(store, gameId, now);
  if (!isCurrentBoardGameId(gameId)) return null;
  const key = pointerKey(gameId);
  const object = await store.get(key);
  const pointer = object && parsePointer(object.body);
  // A board ends at tip, and the reader would refuse it. Stored lines follow the same rule.
  if (!pointer || pointer.gameId !== gameId || !(now.getTime() < Date.parse(pointer.gameStartTime))) return null;
  const stored = await share(
    [CARD_PROP_LINES_VERSION, gameId, pointer.archiveKey, pointer.envelopeChecksum, pointer.manifestChecksum, pointer.observedAt],
    async () => {
      // The reader sees the pointer this key was made from, not one published in between.
      const pinned: CurrentBoardStore = { get: (name) => (name === key ? Promise.resolve(object) : store.get(name)) };
      const lines = await readVerifiedLines(pinned, gameId, now);
      if (!lines) throw new Error('card prop lines: board not available');
      return { observedAt: lines.observedAt, points: [...lines.points] };
    }
  );
  return { observedAt: stored.observedAt, points: new Map(stored.points) };
}
