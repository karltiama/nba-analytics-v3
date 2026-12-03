/**
 * One application configuration serves both published populations.
 * A game with a restoration pointer is the backup population.
 * A game with only a research pointer is a newly finalized game.
 * Both pointers, a corrupt pointer, or a denied read fail closed.
 * Absence is a missing object. A 403 is not absence.
 */
import { PROPS_ARCHIVE_MAX_POINTER_BYTES } from '@/lib/historical/props-observation';
import { PropsArchiveError, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { researchPointerCandidates } from '@/lib/historical/props-research-archive';
import { restorationPointerKey } from '@/lib/historical/props-source-archive';

export type HistoricalPopulation = 'restoration' | 'finalized' | 'missing' | 'denied' | 'corrupt' | 'conflict';

function pointerGameId(body: Buffer): string | null {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { gameId?: unknown };
    return typeof parsed.gameId === 'string' || typeof parsed.gameId === 'number' ? String(parsed.gameId) : null;
  } catch {
    return null;
  }
}

async function readPointer(store: PropsObjectStore, key: string, gameId: string): Promise<'present' | 'missing' | 'denied' | 'corrupt'> {
  let located: 'present' | 'missing' | 'denied' | null = null;
  if (store.locate) {
    try {
      located = await store.locate(key);
    } catch (err) {
      // Production locate is fail-closed for keys outside the exact published.json
      // namespace. Treat that as denied discovery, not an HTTP 500 through the explorer.
      if (err instanceof PropsArchiveError && err.code === 'not_covered') return 'denied';
      throw err;
    }
    if (located === 'missing' || located === 'denied') return located;
  }
  try {
    const object = await store.get(key, PROPS_ARCHIVE_MAX_POINTER_BYTES);
    if (!object) return located === 'present' ? 'denied' : 'missing';
    const named = pointerGameId(object.body);
    if (named !== gameId) return 'corrupt';
    return 'present';
  } catch (err) {
    if (err instanceof PropsArchiveError && err.code === 'not_covered') return 'denied';
    if (err instanceof PropsArchiveError && (err.code === 'corrupt' || err.code === 'too_large' || err.code === 'unsupported_schema')) return 'corrupt';
    throw err;
  }
}

async function readResearchPointer(store: PropsObjectStore, gameId: string): Promise<'present' | 'missing' | 'denied' | 'corrupt'> {
  let sawMissing = false;
  for (const key of researchPointerCandidates(gameId)) {
    const status = await readPointer(store, key, gameId);
    if (status === 'present' || status === 'denied' || status === 'corrupt') return status;
    sawMissing = true;
  }
  return sawMissing ? 'missing' : 'missing';
}

export async function selectHistoricalPopulation(store: PropsObjectStore, gameId: string): Promise<HistoricalPopulation> {
  if (!/^[0-9]+$/.test(gameId)) return 'corrupt';
  const restoration = await readPointer(store, restorationPointerKey(gameId), gameId);
  const research = await readResearchPointer(store, gameId);
  if (restoration === 'denied' || research === 'denied') return 'denied';
  if (restoration === 'corrupt' || research === 'corrupt') return 'corrupt';
  if (restoration === 'present' && research === 'present') return 'conflict';
  if (restoration === 'present') return 'restoration';
  if (research === 'present') return 'finalized';
  return 'missing';
}
