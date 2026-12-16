import type { PlayerPropArchiveEnvelope } from '@/lambda/player-props-snapshot/src/player-prop-snapshot-archive';
import { CURRENT_BOARD_CACHE_MAX_DECODED_BYTES, CURRENT_BOARD_CACHE_TOTAL_DECODED_BYTES } from './bounds';

export type VerifiedSnapshot = {
  archiveKey: string;
  envelopeChecksum: string;
  envelope: PlayerPropArchiveEnvelope;
  decodedBytes: number;
};

export type SnapshotLoad = {
  snapshot: VerifiedSnapshot | null;
  outcome: 'hit' | 'miss' | 'shared';
};

export function snapshotCacheKey(archiveKey: string, envelopeChecksum: string): string {
  return `${archiveKey.length}:${archiveKey}\n${envelopeChecksum.length}:${envelopeChecksum}`;
}

function freezeDeep(value: unknown): void {
  if (value == null || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
}

/**
 * The retained copy drops each row's raw provider payload (raw_json). Board readers never use it,
 * and it is most of a board's heap. The budget still counts the full decoded bytes, so it stays
 * an upper bound on what is held.
 */
function retainedCopy(snapshot: VerifiedSnapshot): VerifiedSnapshot {
  if (!Array.isArray(snapshot.envelope?.rows)) return structuredClone(snapshot);
  return {
    archiveKey: snapshot.archiveKey,
    envelopeChecksum: snapshot.envelopeChecksum,
    decodedBytes: snapshot.decodedBytes,
    envelope: {
      ...snapshot.envelope,
      rows: snapshot.envelope.rows.map((row) => ({ ...row, raw_json: null })),
    },
  };
}

/**
 * Process-local LRU of fully verified envelopes.
 * The budget is the sum of decompressed JSON bytes, not cache age.
 * Insertion order is the eviction order. A read moves the entry to the end.
 */
export class VerifiedSnapshotCache {
  private readonly entries = new Map<string, VerifiedSnapshot>();
  private readonly pending = new Map<string, Promise<VerifiedSnapshot | null>>();
  private retainedBytes = 0;

  /**
   * maxDecodedBytes is the total budget. maxEntryBytes (default: the total) is the largest
   * single snapshot that may be retained; a larger one is served and not stored.
   */
  constructor(
    private readonly maxDecodedBytes: number,
    private readonly maxEntryBytes: number = maxDecodedBytes,
  ) {}

  get retained(): number {
    return this.retainedBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  peek(archiveKey: string, envelopeChecksum: string): VerifiedSnapshot | null {
    const key = snapshotCacheKey(archiveKey, envelopeChecksum);
    const found = this.entries.get(key);
    if (!found) return null;
    this.entries.delete(key);
    this.entries.set(key, found);
    // Stored entries are deep-frozen, so callers share them without a per-read copy.
    // Cloning a ~5 MB board on every hit cost ~200 ms of main-thread time per game.
    return found;
  }

  remember(snapshot: VerifiedSnapshot): boolean {
    if (!Number.isFinite(snapshot.decodedBytes) || snapshot.decodedBytes < 0) return false;
    if (snapshot.decodedBytes > this.maxDecodedBytes || snapshot.decodedBytes > this.maxEntryBytes) return false;
    const key = snapshotCacheKey(snapshot.archiveKey, snapshot.envelopeChecksum);
    const existing = this.entries.get(key);
    if (existing) {
      this.retainedBytes -= existing.decodedBytes;
      this.entries.delete(key);
    }
    while (this.entries.size > 0 && this.retainedBytes + snapshot.decodedBytes > this.maxDecodedBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const removed = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (removed) this.retainedBytes -= removed.decodedBytes;
    }
    const stored = retainedCopy(snapshot);
    freezeDeep(stored);
    this.entries.set(key, stored);
    this.retainedBytes += snapshot.decodedBytes;
    return true;
  }

  async load(
    archiveKey: string,
    envelopeChecksum: string,
    loader: () => Promise<VerifiedSnapshot | null>,
  ): Promise<SnapshotLoad> {
    const hit = this.peek(archiveKey, envelopeChecksum);
    if (hit) return { snapshot: hit, outcome: 'hit' };
    const key = snapshotCacheKey(archiveKey, envelopeChecksum);
    const inflight = this.pending.get(key);
    if (inflight) return { snapshot: await inflight, outcome: 'shared' };
    let resolveFlight: (value: VerifiedSnapshot | null) => void = () => undefined;
    let rejectFlight: (error: unknown) => void = () => undefined;
    const flight = new Promise<VerifiedSnapshot | null>((resolve, reject) => {
      resolveFlight = resolve;
      rejectFlight = reject;
    });
    this.pending.set(key, flight);
    void this.fetch(loader).then(
      (value) => {
        this.pending.delete(key);
        resolveFlight(value);
      },
      (error: unknown) => {
        this.pending.delete(key);
        rejectFlight(error);
      },
    );
    return { snapshot: await flight, outcome: 'miss' };
  }

  private async fetch(loader: () => Promise<VerifiedSnapshot | null>): Promise<VerifiedSnapshot | null> {
    const loaded = await loader();
    if (!loaded) return null;
    if (!this.remember(loaded)) {
      // Not retained: the loader's object is not shared with anyone else, so freeze it in place.
      freezeDeep(loaded);
      return loaded;
    }
    return this.peek(loaded.archiveKey, loaded.envelopeChecksum);
  }
}

let shared: VerifiedSnapshotCache | null = null;

export function sharedVerifiedSnapshotCache(): VerifiedSnapshotCache {
  shared ??= new VerifiedSnapshotCache(CURRENT_BOARD_CACHE_TOTAL_DECODED_BYTES, CURRENT_BOARD_CACHE_MAX_DECODED_BYTES);
  return shared;
}

export function resetVerifiedSnapshotCacheForTests(): void {
  shared = null;
}
