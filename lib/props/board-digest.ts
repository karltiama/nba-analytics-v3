/**
 * Small facts worked out from one game's verified current board (4-6 MB for a full slate), kept
 * so that a page view does not read the board again.
 */
import { parsePointer, readCurrentBoard, type CurrentBoardRow, type CurrentBoardStore } from '@/lib/props/s3-current-board/read';
import { isCurrentBoardGameId, pointerKey } from '@/lib/props/s3-current-board/pointer';
import { VerifiedSnapshotCache, type SnapshotLoad, type VerifiedSnapshot } from '@/lib/props/s3-current-board/snapshot-cache';

export type BoardDigestSpec<T> = {
  /** Bump when `digest` changes, so values worked out by the old rule are not reused. */
  version: string;
  /** Must return plain JSON: the value is stored in a cache that server instances share. */
  digest: (board: { observedAt: string; rows: CurrentBoardRow[] }) => T;
};

/**
 * Returns the value stored under `key`, or runs `compute` and stores it. A rejection is not stored.
 * The key names one immutable board, so a stored value never goes out of date.
 */
export type ShareBoardDigest<T> = (key: string[], compute: () => Promise<T>) => Promise<T>;

/** Boards are pulled a few times a day, and readers show when the lines were captured. */
export const BOARD_DIGEST_TTL_MS = 2 * 60_000;

/**
 * Hands the verified board straight to the reader. The shared cache deep-copies a whole board three
 * times to keep it, which costs more than the read, and only the digest is kept here.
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
 * Keeps each game's digest for two minutes, and one store (one S3 connection and credential) per
 * process. A failed or empty read is not kept.
 */
export function createBoardDigestLoader<T>(
  openStore: () => CurrentBoardStore | undefined,
  spec: BoardDigestSpec<T>,
  share?: ShareBoardDigest<T>
): (gameId: string, now: Date) => Promise<T | null> {
  let store: CurrentBoardStore | undefined;
  const kept = new Map<string, { at: number; value: Promise<T | null> }>();
  return (gameId, now) => {
    const at = now.getTime();
    for (const [id, entry] of kept) if (at - entry.at >= BOARD_DIGEST_TTL_MS) kept.delete(id);
    const found = kept.get(gameId);
    if (found) return found.value;
    store ??= openStore();
    if (!store) return Promise.resolve(null);
    const value = loadBoardDigest(store, spec, gameId, now, share);
    const entry = { at, value };
    kept.set(gameId, entry);
    const drop = () => {
      if (kept.get(gameId) === entry) kept.delete(gameId);
    };
    value.then((result) => {
      if (result == null) drop();
    }, drop);
    return value;
  };
}

async function readDigest<T>(store: CurrentBoardStore, spec: BoardDigestSpec<T>, gameId: string, now: Date): Promise<T | null> {
  const board = await readCurrentBoard({ store, gameId, now: now.toISOString(), includeStale: true, cache: UNKEPT });
  return board.available ? spec.digest(board) : null;
}

/**
 * With `share`, only the small pointer is read every time. The board it names is read and verified
 * once, and every later reader of the same board gets the stored digest.
 */
export async function loadBoardDigest<T>(
  store: CurrentBoardStore,
  spec: BoardDigestSpec<T>,
  gameId: string,
  now: Date,
  share?: ShareBoardDigest<T>
): Promise<T | null> {
  if (!share) return readDigest(store, spec, gameId, now);
  if (!isCurrentBoardGameId(gameId)) return null;
  const key = pointerKey(gameId);
  const object = await store.get(key);
  const pointer = object && parsePointer(object.body);
  // A board ends at tip, and the reader would refuse it. A stored digest follows the same rule.
  if (!pointer || pointer.gameId !== gameId || !(now.getTime() < Date.parse(pointer.gameStartTime))) return null;
  return share(
    [spec.version, gameId, pointer.archiveKey, pointer.envelopeChecksum, pointer.manifestChecksum, pointer.observedAt],
    async () => {
      // The reader sees the pointer this key was made from, not one published in between.
      const pinned: CurrentBoardStore = { get: (name) => (name === key ? Promise.resolve(object) : store.get(name)) };
      const value = await readDigest(pinned, spec, gameId, now);
      if (value == null) throw new Error('board digest: board not available');
      return value;
    }
  );
}
