/**
 * Immutable game objects plus a publication pointer.
 * A late observation writes a new object. The previous object stays.
 * The pointer moves only when every previous observation is present and unchanged.
 * A new id may be appended. A changed price, line, or timestamp is a conflict.
 */

import { createGunzip, gzipSync } from 'node:zlib';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { discoverExactPointer, isHistoricalPointerKey } from '@/lib/historical/props-pointer-discovery';
import {
  PROPS_ARCHIVE_MAX_COMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_GAMES_PER_QUERY,
  PROPS_ARCHIVE_MAX_POINTER_BYTES,
  PROPS_OBSERVATION_SCHEMA,
  type PropsObservationV1,
  canonicalObservationLine,
  observationChecksum,
  sha256Buffer,
  sortObservations,
  sourceIdChecksum,
} from '@/lib/historical/props-observation';

export const PROPS_ARCHIVE_PREFIX = 'historical-props/schema=props-observations.v1';
const PRODUCTION_BUCKET = 'nba-analytics-data-260029269390';

export class PropsArchiveError extends Error {
  constructor(
    readonly code: 'missing' | 'incomplete' | 'corrupt' | 'unsupported_schema' | 'not_covered' | 'conflict' | 'too_large',
    message: string
  ) {
    super(message);
    this.name = 'PropsArchiveError';
  }
}

export type PropsArchivePointer = {
  schema: typeof PROPS_OBSERVATION_SCHEMA;
  gameId: number;
  objectKey: string;
  objectSha256: string;
  observationCount: number;
  pullCount: number;
  minFetchedAt: string;
  maxFetchedAt: string;
  observationChecksum: string;
  sourceIdChecksum: string;
};

export type PropsGameObject = {
  key: string;
  body: Buffer;
  sha256: string;
  pointer: PropsArchivePointer;
  rows: PropsObservationV1[];
};

export type PropsObjectGet = { body: Buffer; etag: string; contentType?: string; checksumSha256?: string };

export type PropsObjectStore = {
  putIfAbsent(key: string, body: Buffer, contentType: string): Promise<'created' | 'exists'>;
  putPointer(key: string, body: Buffer, match: { ifNoneMatch: '*' } | { ifMatch: string }): Promise<'created' | 'conflict'>;
  get(key: string, maxBytes: number): Promise<PropsObjectGet | null>;
  /** Exact pointer existence. Absent on stores whose GetObject 404 already means missing. */
  locate?(key: string): Promise<'present' | 'missing' | 'denied'>;
};

export function assertIsolatedPropsBucket(bucket: string): void {
  if (bucket === PRODUCTION_BUCKET || /amazonaws\.com|supabase/i.test(bucket)) {
    throw new PropsArchiveError('not_covered', 'historical props archive refuses the production bucket');
  }
}

export function propsObjectKey(gameId: number, checksum: string): string {
  if (!Number.isInteger(gameId) || gameId <= 0) throw new PropsArchiveError('not_covered', 'game id is invalid');
  if (!/^[0-9a-f]{64}$/.test(checksum)) throw new PropsArchiveError('corrupt', 'object checksum is invalid');
  return `${PROPS_ARCHIVE_PREFIX}/game=${gameId}/objects/${checksum}.json.gz`;
}

export function propsPointerKey(gameId: number): string {
  if (!Number.isInteger(gameId) || gameId <= 0) throw new PropsArchiveError('not_covered', 'game id is invalid');
  return `${PROPS_ARCHIVE_PREFIX}/game=${gameId}/published.json`;
}

export function gunzipBounded(input: Buffer, maxOut: number): Promise<Buffer> {
  if (input.length > PROPS_ARCHIVE_MAX_COMPRESSED_BYTES) {
    throw new PropsArchiveError('too_large', 'compressed archive exceeds the object cap');
  }
  return new Promise((resolve, reject) => {
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(err);
    };
    gunzip.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxOut) {
        fail(new PropsArchiveError('too_large', 'decompressed archive exceeds the output cap'));
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    gunzip.on('error', () => fail(new PropsArchiveError('corrupt', 'archive gzip is unreadable')));
    gunzip.end(input);
  });
}

export function buildGameArchive(rows: PropsObservationV1[]): PropsGameObject {
  const sorted = sortObservations(rows);
  if (sorted.length === 0) throw new PropsArchiveError('incomplete', 'a game archive has no observations');
  const gameId = sorted[0]!.gameId;
  if (sorted.some((row) => row.gameId !== gameId)) throw new PropsArchiveError('conflict', 'a game archive contains another game');
  const json = Buffer.from(`${sorted.map(canonicalObservationLine).join('\n')}\n`, 'utf8');
  if (json.length > PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES) {
    throw new PropsArchiveError('too_large', 'logical archive exceeds the output cap');
  }
  const body = gzipSync(json);
  if (body.length > PROPS_ARCHIVE_MAX_COMPRESSED_BYTES) {
    throw new PropsArchiveError('too_large', 'compressed archive exceeds the object cap');
  }
  const pulls = new Set(sorted.map((row) => row.pullRunId).filter((id): id is string => id != null));
  const checksum = sha256Buffer(body);
  const pointer: PropsArchivePointer = {
    schema: PROPS_OBSERVATION_SCHEMA,
    gameId,
    objectKey: propsObjectKey(gameId, checksum),
    objectSha256: checksum,
    observationCount: sorted.length,
    pullCount: pulls.size,
    minFetchedAt: sorted[0]!.fetchedAt,
    maxFetchedAt: sorted[sorted.length - 1]!.fetchedAt,
    observationChecksum: observationChecksum(sorted),
    sourceIdChecksum: sourceIdChecksum(sorted),
  };
  return { key: pointer.objectKey, body, sha256: checksum, pointer, rows: sorted };
}

export async function parseGameArchive(body: Buffer, expectedSha256: string): Promise<PropsObservationV1[]> {
  if (sha256Buffer(body) !== expectedSha256) throw new PropsArchiveError('corrupt', 'game object checksum does not match');
  const text = (await gunzipBounded(body, PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES)).toString('utf8');
  let rows: PropsObservationV1[];
  try {
    rows = text
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as PropsObservationV1);
  } catch {
    throw new PropsArchiveError('corrupt', 'game object is not observation json');
  }
  try {
    return sortObservations(rows);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'game object is invalid';
    if (message.includes('schema')) throw new PropsArchiveError('unsupported_schema', message);
    if (message.includes('cap')) throw new PropsArchiveError('too_large', message);
    throw new PropsArchiveError('corrupt', message);
  }
}

function parsePointer(body: Buffer): PropsArchivePointer {
  if (body.length > PROPS_ARCHIVE_MAX_POINTER_BYTES) throw new PropsArchiveError('too_large', 'publication pointer exceeds its cap');
  let pointer: PropsArchivePointer;
  try {
    pointer = JSON.parse(body.toString('utf8')) as PropsArchivePointer;
  } catch {
    throw new PropsArchiveError('corrupt', 'publication pointer is not json');
  }
  if (pointer.schema !== PROPS_OBSERVATION_SCHEMA) throw new PropsArchiveError('unsupported_schema', 'publication pointer schema is unsupported');
  if (!pointer.objectKey || !pointer.objectSha256 || !Number.isInteger(pointer.observationCount)) {
    throw new PropsArchiveError('incomplete', 'publication pointer is missing identity');
  }
  return pointer;
}

export async function publishGameArchive(
  store: PropsObjectStore,
  rows: PropsObservationV1[]
): Promise<{ status: 'created' | 'idempotent' | 'extended'; pointer: PropsArchivePointer; requests: number }> {
  const object = buildGameArchive(rows);
  let requests = 0;
  requests += 1;
  const put = await store.putIfAbsent(object.key, object.body, 'application/gzip');
  if (put === 'exists') {
    requests += 1;
    const existing = await store.get(object.key, PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
    if (!existing || sha256Buffer(existing.body) !== object.sha256) {
      throw new PropsArchiveError('conflict', 'an object key already holds different bytes');
    }
  }
  const pointerKey = propsPointerKey(object.pointer.gameId);
  const pointerBody = Buffer.from(`${JSON.stringify(object.pointer)}\n`, 'utf8');
  requests += 1;
  const current = await store.get(pointerKey, PROPS_ARCHIVE_MAX_POINTER_BYTES);
  if (!current) {
    requests += 1;
    const created = await store.putPointer(pointerKey, pointerBody, { ifNoneMatch: '*' });
    if (created === 'conflict') throw new PropsArchiveError('conflict', 'a publication pointer was created concurrently');
    return { status: 'created', pointer: object.pointer, requests };
  }
  const previous = parsePointer(current.body);
  if (previous.objectSha256 === object.sha256 && previous.observationChecksum === object.pointer.observationChecksum) {
    return { status: 'idempotent', pointer: object.pointer, requests };
  }
  requests += 1;
  const previousObject = await store.get(previous.objectKey, PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
  if (!previousObject) throw new PropsArchiveError('incomplete', 'the published object is missing');
  const previousRows = await parseGameArchive(previousObject.body, previous.objectSha256);
  if (observationChecksum(previousRows) !== previous.observationChecksum || sourceIdChecksum(previousRows) !== previous.sourceIdChecksum) {
    throw new PropsArchiveError('corrupt', 'the published object does not match its pointer');
  }
  const nextById = new Map(object.rows.map((row) => [row.id, canonicalObservationLine(row)]));
  for (const previousRow of previousRows) {
    const nextLine = nextById.get(previousRow.id);
    if (nextLine == null) throw new PropsArchiveError('conflict', 'a later publication dropped a source observation');
    if (nextLine !== canonicalObservationLine(previousRow)) {
      throw new PropsArchiveError('conflict', 'a later publication changed an archived observation');
    }
  }
  requests += 1;
  const replaced = await store.putPointer(pointerKey, pointerBody, { ifMatch: current.etag });
  if (replaced === 'conflict') throw new PropsArchiveError('conflict', 'the publication pointer changed before it could move');
  return { status: 'extended', pointer: object.pointer, requests };
}

export async function readPublishedGame(
  store: PropsObjectStore,
  gameId: number
): Promise<{ rows: PropsObservationV1[]; pointer: PropsArchivePointer; requests: number; bytes: number }> {
  let requests = 0;
  let bytes = 0;
  requests += 1;
  const pointerObject = await store.get(propsPointerKey(gameId), PROPS_ARCHIVE_MAX_POINTER_BYTES);
  if (!pointerObject) throw new PropsArchiveError('missing', 'no published archive for this game');
  bytes += pointerObject.body.length;
  const pointer = parsePointer(pointerObject.body);
  if (pointer.gameId !== gameId) throw new PropsArchiveError('corrupt', 'publication pointer names another game');
  requests += 1;
  const object = await store.get(pointer.objectKey, PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
  if (!object) throw new PropsArchiveError('incomplete', 'the published object is missing');
  bytes += object.body.length;
  const rows = await parseGameArchive(object.body, pointer.objectSha256);
  if (rows.length !== pointer.observationCount) throw new PropsArchiveError('incomplete', 'observation count does not match the pointer');
  if (observationChecksum(rows) !== pointer.observationChecksum) throw new PropsArchiveError('corrupt', 'observation checksum does not match the pointer');
  if (sourceIdChecksum(rows) !== pointer.sourceIdChecksum) throw new PropsArchiveError('corrupt', 'source identity checksum does not match the pointer');
  const pulls = new Set(rows.map((row) => row.pullRunId).filter((id): id is string => id != null));
  if (pulls.size !== pointer.pullCount) throw new PropsArchiveError('incomplete', 'pull count does not match the pointer');
  return { rows, pointer, requests, bytes };
}

export async function readPublishedGames(store: PropsObjectStore, gameIds: number[]): Promise<{
  rows: PropsObservationV1[];
  requests: number;
  bytes: number;
}> {
  if (gameIds.length === 0 || gameIds.length > PROPS_ARCHIVE_MAX_GAMES_PER_QUERY) {
    throw new PropsArchiveError('not_covered', 'game query is outside the read bound');
  }
  const rows: PropsObservationV1[] = [];
  let requests = 0;
  let bytes = 0;
  for (const gameId of gameIds) {
    const read = await readPublishedGame(store, gameId);
    rows.push(...read.rows);
    requests += read.requests;
    bytes += read.bytes;
  }
  return { rows, requests, bytes };
}

export function logicalJsonBytes(rows: PropsObservationV1[]): number {
  return Buffer.byteLength(`${rows.map(canonicalObservationLine).join('\n')}\n`, 'utf8');
}

const PRODUCTION_PROPS_BUCKET = 'nba-analytics-data-260029269390';

export function productionPropsObjectStore(client: S3Client, bucket: string): PropsObjectStore {
  if (bucket !== PRODUCTION_PROPS_BUCKET) {
    throw new PropsArchiveError('not_covered', 'production props archive refuses a different bucket');
  }
  const writable = (key: string) => /^historical-props\/schema=props-observations\.v1\/game=[0-9]+\/(?:objects\/[0-9a-f]{64}\.json\.gz|published\.json)$/.test(key)
    || /^historical-props\/schema=props-research\.v(?:1|2)\/game=[0-9]+\/(?:objects\/[0-9a-f]{64}\.json\.gz|published\.json)$/.test(key)
    || /^historical-props\/schema=props-publication-owner\.v1\/game=[0-9]+\/published\.json$/.test(key);
  const readable = (key: string) => writable(key)
    || /^historical-props\/schema=props-source-restoration\.v1\/game=[0-9]+\/(?:objects\/[0-9a-f]{64}\.json\.gz|published\.json)$/.test(key);
  const guardWrite = (key: string) => {
    if (!writable(key)) throw new PropsArchiveError('not_covered', 'production props archive key is outside the historical namespace');
  };
  const guardRead = (key: string) => {
    if (!readable(key)) throw new PropsArchiveError('not_covered', 'production props archive key is outside the historical namespace');
  };
  return {
    async putIfAbsent(key, body, contentType) {
      guardWrite(key);
      if (!key.includes('/objects/')) throw new PropsArchiveError('not_covered', 'production object create is only for content-addressed objects');
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, IfNoneMatch: '*' }));
        return 'created';
      } catch (err) {
        if (isPrecondition(err)) return 'exists';
        throw err;
      }
    },
    async putPointer(key, body, match) {
      guardWrite(key);
      if (!key.endsWith('/published.json')) throw new PropsArchiveError('not_covered', 'production pointer update is only for published.json');
      try {
        await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json',
          ...(('ifNoneMatch' in match) ? { IfNoneMatch: '*' } : { IfMatch: match.ifMatch }),
        }));
        return 'created';
      } catch (err) {
        if (isPrecondition(err)) return 'conflict';
        throw err;
      }
    },
    async locate(key) {
      guardRead(key);
      if (!isHistoricalPointerKey(key)) {
        throw new PropsArchiveError('not_covered', 'production props discovery is only for one published pointer');
      }
      return discoverExactPointer(client, bucket, key);
    },
    async get(key, maxBytes) {
      guardRead(key);
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!out.Body) return null;
        if (out.ContentLength != null && out.ContentLength > maxBytes) {
          throw new PropsArchiveError('too_large', 'object content length exceeds the cap');
        }
        const body = await readAtMost(out.Body, maxBytes);
        return { body, etag: out.ETag ?? '' };
      } catch (err) {
        if (err instanceof PropsArchiveError) throw err;
        if (isMissing(err)) return null;
        const status = (err as { $metadata?: { httpStatusCode?: number }; name?: string }).$metadata?.httpStatusCode;
        const name = err instanceof Error ? err.name : '';
        if (status === 403 || name === 'AccessDenied') {
          // Prefix-conditioned ListBucket makes missing keys look like AccessDenied.
          // For create-only published.json pointers we may Get, treat that as absence.
          if (/\/published\.json$/.test(key) && writable(key)) return null;
          throw new PropsArchiveError('not_covered', 'production props archive read was denied and does not prove the object is absent');
        }
        throw err;
      }
    },
  };
}

export function s3PropsObjectStore(client: S3Client, bucket: string): PropsObjectStore {
  assertIsolatedPropsBucket(bucket);
  return {
    async putIfAbsent(key, body, contentType) {
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, IfNoneMatch: '*' }));
        return 'created';
      } catch (err) {
        if (isPrecondition(err)) return 'exists';
        throw err;
      }
    },
    async putPointer(key, body, match) {
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: 'application/json',
            ...(('ifNoneMatch' in match) ? { IfNoneMatch: '*' } : { IfMatch: match.ifMatch }),
          })
        );
        return 'created';
      } catch (err) {
        if (isPrecondition(err)) return 'conflict';
        throw err;
      }
    },
    async get(key, maxBytes) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!out.Body) return null;
        if (out.ContentLength != null && out.ContentLength > maxBytes) {
          throw new PropsArchiveError('too_large', 'object content length exceeds the cap');
        }
        const body = await readAtMost(out.Body, maxBytes);
        return { body, etag: out.ETag ?? '' };
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },
  };
}

async function readAtMost(body: { transformToByteArray: () => Promise<Uint8Array> }, maxBytes: number): Promise<Buffer> {
  const bytes = Buffer.from(await body.transformToByteArray());
  if (bytes.length > maxBytes) throw new PropsArchiveError('too_large', 'object body exceeds the cap');
  return bytes;
}

function isPrecondition(err: unknown): boolean {
  const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  const name = err instanceof Error ? err.name : '';
  return status === 409 || status === 412 || name === 'PreconditionFailed' || name === 'ConditionalRequestConflict';
}

function isMissing(err: unknown): boolean {
  const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  const name = err instanceof Error ? err.name : '';
  return status === 404 || name === 'NotFound' || name === 'NoSuchKey';
}

export class MemoryPropsObjectStore implements PropsObjectStore {
  readonly objects = new Map<string, { body: Buffer; etag: string }>();
  private serial = 0;

  async putIfAbsent(key: string, body: Buffer, _contentType: string): Promise<'created' | 'exists'> {
    if (this.objects.has(key)) return 'exists';
    this.serial += 1;
    this.objects.set(key, { body: Buffer.from(body), etag: `"${this.serial}"` });
    return 'created';
  }

  async putPointer(key: string, body: Buffer, match: { ifNoneMatch: '*' } | { ifMatch: string }): Promise<'created' | 'conflict'> {
    const current = this.objects.get(key);
    if ('ifNoneMatch' in match) {
      if (current) return 'conflict';
    } else if (!current || current.etag !== match.ifMatch) {
      return 'conflict';
    }
    this.serial += 1;
    this.objects.set(key, { body: Buffer.from(body), etag: `"${this.serial}"` });
    return 'created';
  }

  async get(key: string, maxBytes: number): Promise<PropsObjectGet | null> {
    const found = this.objects.get(key);
    if (!found) return null;
    if (found.body.length > maxBytes) throw new PropsArchiveError('too_large', 'object body exceeds the cap');
    return { body: Buffer.from(found.body), etag: found.etag };
  }
}

