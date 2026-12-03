/**
 * Server-only production reader for props-source-restoration.v1.
 * Disabled unless HISTORICAL_PRODUCTION_READER=enabled and the target is production.
 * It does not fall back to PostgreSQL and it does not use the publication role.
 */
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { awsCredentialsProvider } from '@vercel/oidc-aws-credentials-provider';
import { PropsArchiveError, type PropsObjectGet, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { discoverExactPointer, isHistoricalPointerKey } from '@/lib/historical/props-pointer-discovery';
import { PROPS_ARCHIVE_MAX_COMPRESSED_BYTES, PROPS_ARCHIVE_MAX_POINTER_BYTES } from '@/lib/historical/props-observation';

if (typeof window !== 'undefined') throw new Error('production restoration reader is server-only');

export const PRODUCTION_RESTORATION_BUCKET = 'nba-analytics-data-260029269390';
export const PRODUCTION_RESTORATION_PREFIX = 'historical-props/schema=props-source-restoration.v1/';
export const PRODUCTION_RESTORATION_ROLE_ARN = 'arn:aws:iam::260029269390:role/court-context-restoration-read-production';
export const PRODUCTION_HISTORICAL_ROLE_ARN = 'arn:aws:iam::260029269390:role/court-context-historical-read-production';
const CURRENT_BOARD_ROLE = 'court-context-current-board-read-production';
export const PRODUCTION_READER_CACHE_MAX_OBJECTS = 8;
export const PRODUCTION_READER_CACHE_MAX_BYTES = 32_000_000;
const PUBLICATION_ROLE = 'court-context-props-offline-publication';

export type RestorationReadState = 'ready' | 'missing' | 'corrupt' | 'unavailable';

export function productionRestorationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HISTORICAL_PROPS_SOURCE === 'restoration'
    && env.HISTORICAL_RESTORATION_TARGET === 'production'
    && env.HISTORICAL_PRODUCTION_READER === 'enabled';
}

export function assertProductionRestorationTarget(env: NodeJS.ProcessEnv = process.env): void {
  if (!productionRestorationEnabled(env)) throw new Error('production restoration reader is disabled');
  if (env.HISTORICAL_RESTORATION_BUCKET !== PRODUCTION_RESTORATION_BUCKET) {
    throw new Error('production restoration reader refuses a different bucket');
  }
  if (env.HISTORICAL_RESTORATION_ENDPOINT) throw new Error('production restoration reader refuses a custom endpoint');
  const role = env.HISTORICAL_RESTORATION_ROLE_ARN ?? PRODUCTION_RESTORATION_ROLE_ARN;
  if (role !== PRODUCTION_RESTORATION_ROLE_ARN || role.includes(PUBLICATION_ROLE)) {
    throw new Error('production restoration reader refuses the publication role');
  }
  const environment = env.VERCEL_TARGET_ENV ?? env.VERCEL_ENV;
  if (env.VERCEL !== '1' || environment !== 'production') {
    throw new Error('production restoration reader is disabled');
  }
}

export function productionRestorationStore(env: NodeJS.ProcessEnv = process.env): PropsObjectStore {
  assertProductionRestorationTarget(env);
  const client = new S3Client({
    region: 'us-east-1',
    credentials: awsCredentialsProvider({
      roleArn: PRODUCTION_RESTORATION_ROLE_ARN,
      clientConfig: { region: 'us-east-1' },
    }),
  });
  return productionReadStore(client, restorationKey);
}

export function productionHistoricalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HISTORICAL_PROPS_SOURCE === 's3_historical'
    && env.HISTORICAL_RESTORATION_TARGET === 'production'
    && env.HISTORICAL_PRODUCTION_READER === 'enabled';
}

export function assertProductionHistoricalTarget(env: NodeJS.ProcessEnv = process.env): void {
  if (!productionHistoricalEnabled(env)) throw new Error('production historical reader is disabled');
  if (env.HISTORICAL_RESTORATION_BUCKET !== PRODUCTION_RESTORATION_BUCKET) {
    throw new Error('production historical reader refuses a different bucket');
  }
  if (env.HISTORICAL_RESTORATION_ENDPOINT) throw new Error('production historical reader refuses a custom endpoint');
  const role = env.HISTORICAL_RESTORATION_ROLE_ARN ?? PRODUCTION_HISTORICAL_ROLE_ARN;
  if (role !== PRODUCTION_HISTORICAL_ROLE_ARN || role.includes(PUBLICATION_ROLE) || role.includes(CURRENT_BOARD_ROLE)) {
    throw new Error('production historical reader refuses the current-board and publication roles');
  }
  const environment = env.VERCEL_TARGET_ENV ?? env.VERCEL_ENV;
  if (env.VERCEL !== '1' || environment !== 'production') {
    throw new Error('production historical reader is disabled');
  }
}

export function productionHistoricalStore(env: NodeJS.ProcessEnv = process.env): PropsObjectStore {
  assertProductionHistoricalTarget(env);
  const client = new S3Client({
    region: 'us-east-1',
    credentials: awsCredentialsProvider({
      roleArn: PRODUCTION_HISTORICAL_ROLE_ARN,
      clientConfig: { region: 'us-east-1' },
    }),
  });
  return productionReadStore(client, historicalKey);
}

function restorationKey(key: string): boolean {
  return /^historical-props\/schema=props-source-restoration\.v1\/game=[0-9]+\/(?:objects\/[0-9a-f]{64}\.json\.gz|published\.json|provenance\.json)$/.test(key);
}

/** Exact-object allowlist for the production historical reader (research.v2 write schema + v1 reads). */
export function isProductionHistoricalObjectKey(key: string): boolean {
  return /^historical-props\/schema=props-(?:source-restoration\.v1|observations\.v1|research\.v(?:1|2))\/game=[0-9]+\/(?:objects\/[0-9a-f]{64}\.json\.gz|published\.json|provenance\.json)$/.test(
    key
  );
}

function historicalKey(key: string): boolean {
  return isProductionHistoricalObjectKey(key);
}

export function productionReadStore(client: S3Client, allowed: (key: string) => boolean = restorationKey): PropsObjectStore {
  const get = async (key: string, maxBytes: number): Promise<PropsObjectGet | null> => {
    if (!allowed(key)) {
      throw new PropsArchiveError('not_covered', 'production historical read is outside the namespace');
    }
    try {
      const out = await client.send(new GetObjectCommand({ Bucket: PRODUCTION_RESTORATION_BUCKET, Key: key }));
      if (!out.Body) return null;
      if (out.ContentLength != null && out.ContentLength > maxBytes) {
        throw new PropsArchiveError('too_large', 'production restoration object exceeds the cap');
      }
      const body = Buffer.from(await out.Body.transformToByteArray());
      assertReadBounds(body.length, maxBytes === PROPS_ARCHIVE_MAX_POINTER_BYTES);
      return { body, etag: out.ETag ?? '' };
    } catch (err) {
      if (err instanceof PropsArchiveError) throw err;
      const status = (err as { $metadata?: { httpStatusCode?: number }; name?: string }).$metadata?.httpStatusCode;
      const name = err instanceof Error ? err.name : '';
      if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') return null;
      if (status === 403 || name === 'AccessDenied') {
        throw new PropsArchiveError('not_covered', 'production restoration read was denied and does not prove the object is absent');
      }
      throw err;
    }
  };
  return {
    get,
    async locate(key) {
      if (!allowed(key) || !isHistoricalPointerKey(key)) {
        throw new PropsArchiveError('not_covered', 'production historical discovery is only for one published pointer');
      }
      return discoverExactPointer(client, PRODUCTION_RESTORATION_BUCKET, key);
    },
    putIfAbsent: async () => { throw new PropsArchiveError('not_covered', 'production restoration reader cannot write'); },
    putPointer: async () => { throw new PropsArchiveError('not_covered', 'production restoration reader cannot write'); },
  };
}

export function assertReadBounds(bytes: number, pointer: boolean): void {
  const cap = pointer ? PROPS_ARCHIVE_MAX_POINTER_BYTES : PROPS_ARCHIVE_MAX_COMPRESSED_BYTES;
  if (bytes > cap) throw new PropsArchiveError('too_large', 'production restoration object exceeds the cap');
}
