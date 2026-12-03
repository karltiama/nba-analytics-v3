/**
 * Existence check for one historical pointer key.
 * GetObject returns 403 for a missing key when the caller cannot list the bucket.
 * Listing is one exact prefix and one returned key. A longer key is not a match.
 * A denied list stays denied. It is not rewritten as absence.
 */
import { ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';

export const POINTER_DISCOVERY_MAX_KEYS = 1;

export type PointerDiscovery = 'present' | 'missing' | 'denied';

const POINTER_KEY = /^historical-props\/schema=props-(?:source-restoration\.v1|observations\.v1|research\.v(?:1|2)|publication-owner\.v1)\/game=[0-9]+\/published\.json$/;

export function isHistoricalPointerKey(key: string): boolean {
  return POINTER_KEY.test(key);
}

type ListResult = { Contents?: Array<{ Key?: string }> };

export async function discoverExactPointer(
  client: Pick<S3Client, 'send'>,
  bucket: string,
  key: string,
): Promise<PointerDiscovery> {
  if (!isHistoricalPointerKey(key)) {
    throw new Error('pointer discovery accepts only one published.json key');
  }
  try {
    const listed = await client.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: key,
      MaxKeys: POINTER_DISCOVERY_MAX_KEYS,
    })) as ListResult;
    const keys = listed.Contents ?? [];
    if (keys.length > POINTER_DISCOVERY_MAX_KEYS) {
      throw new Error('pointer discovery returned more than one key');
    }
    return keys.some((item) => item.Key === key) ? 'present' : 'missing';
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number }; name?: string }).$metadata?.httpStatusCode;
    const name = err instanceof Error ? err.name : '';
    if (status === 403 || name === 'AccessDenied' || name === 'Forbidden') return 'denied';
    throw err;
  }
}
