/**
 * One conditional object decides which publisher may write a game.
 * S3 cannot exclude two different keys in one request. Both publishers
 * create this key with If-None-Match before any archive object. The loser
 * reads the winner and writes nothing else.
 */
import { PropsArchiveError, type PropsObjectStore } from '@/lib/historical/props-observation-archive';

export const PUBLICATION_OWNER_SCHEMA = 'props-publication-owner.v1';

export function publicationOwnerKey(gameId: string): string {
  if (!/^[0-9]+$/.test(gameId)) throw new PropsArchiveError('not_covered', 'publication owner game id is invalid');
  return `historical-props/schema=${PUBLICATION_OWNER_SCHEMA}/game=${gameId}/published.json`;
}

export type PublicationOwnerName = 'restoration' | 'research';

export async function claimPublicationOwner(
  store: PropsObjectStore,
  gameId: string,
  owner: PublicationOwnerName,
): Promise<'claimed' | 'owned' | 'blocked' | 'corrupt' | 'denied'> {
  const key = publicationOwnerKey(gameId);
  const body = Buffer.from(`${JSON.stringify({ schema: PUBLICATION_OWNER_SCHEMA, gameId, owner })}\n`, 'utf8');
  try {
    const created = await store.putPointer(key, body, { ifNoneMatch: '*' });
    if (created === 'created') return 'claimed';
  } catch (err) {
    if (err instanceof PropsArchiveError && err.code === 'not_covered') return 'denied';
    throw err;
  }
  try {
    const current = await store.get(key, 4096);
    if (!current) return 'denied';
    const parsed = JSON.parse(current.body.toString('utf8')) as { schema?: unknown; gameId?: unknown; owner?: unknown };
    if (parsed.schema !== PUBLICATION_OWNER_SCHEMA || String(parsed.gameId) !== gameId) return 'corrupt';
    if (parsed.owner === owner) return 'owned';
    if (parsed.owner === 'restoration' || parsed.owner === 'research') return 'blocked';
    return 'corrupt';
  } catch (err) {
    if (err instanceof SyntaxError) return 'corrupt';
    if (err instanceof PropsArchiveError && err.code === 'not_covered') return 'denied';
    if (err instanceof PropsArchiveError) return 'corrupt';
    throw err;
  }
}
