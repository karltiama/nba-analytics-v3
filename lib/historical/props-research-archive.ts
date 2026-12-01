/**
 * Immutable research artifacts. One object holds the closing rows and the
 * first-seen rows for one Final game, bound to one observation-archive checksum.
 * The existing closing.json writer is a different contract: it does not carry
 * first-seen rows or that checksum.
 *
 * A Final game is published once for a source checksum. An in-progress game is
 * not published. A later observation archive, with new ids only, gets a new
 * research object. The previous object stays.
 */

import { gzipSync } from 'node:zlib';
import {
  PROPS_ARCHIVE_MAX_COMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_POINTER_BYTES,
  sha256Buffer,
} from '@/lib/historical/props-observation';
import {
  PropsArchiveError,
  gunzipBounded,
  propsObjectKey,
  type PropsObjectStore,
} from '@/lib/historical/props-observation-archive';
import {
  PROPS_RESEARCH_SCHEMA,
  type ResearchArtifact,
  researchChecksum,
  researchLineText,
} from '@/lib/historical/props-research';

export const PROPS_RESEARCH_PREFIX = 'historical-props/schema=props-research.v1';

export type ResearchPointer = {
  schema: typeof PROPS_RESEARCH_SCHEMA;
  gameId: string;
  objectKey: string;
  objectSha256: string;
  sourceObjectSha256: string | null;
  sourceObservationChecksum: string | null;
  provenance?: ResearchArtifact['provenance'];
  sourceCoverage?: ResearchArtifact['sourceCoverage'];
  closingCount: number;
  firstSeenCount: number;
  closingChecksum: string;
  firstSeenChecksum: string;
  completeness: ResearchArtifact['completeness'];
  origin: ResearchArtifact['origin'];
};

export function researchObjectKey(gameId: string, checksum: string): string {
  if (!/^[0-9]+$/.test(gameId)) throw new PropsArchiveError('not_covered', 'research game id is invalid');
  return `${PROPS_RESEARCH_PREFIX}/game=${gameId}/objects/${checksum}.json.gz`;
}

export function researchPointerKey(gameId: string): string {
  if (!/^[0-9]+$/.test(gameId)) throw new PropsArchiveError('not_covered', 'research game id is invalid');
  return `${PROPS_RESEARCH_PREFIX}/game=${gameId}/published.json`;
}

export function encodeResearchArtifact(artifact: ResearchArtifact): { body: Buffer; sha256: string; logicalBytes: number } {
  if (artifact.schema !== PROPS_RESEARCH_SCHEMA) throw new PropsArchiveError('unsupported_schema', 'research schema is unsupported');
  if (artifact.closing.length !== artifact.closingCount || artifact.firstSeen.length !== artifact.firstSeenCount) {
    throw new PropsArchiveError('incomplete', 'research counts do not match the rows');
  }
  if (researchChecksum(artifact.closing) !== artifact.closingChecksum || researchChecksum(artifact.firstSeen) !== artifact.firstSeenChecksum) {
    throw new PropsArchiveError('corrupt', 'research checksum does not match the rows');
  }
  const logical = Buffer.from(`${JSON.stringify(artifact)}\n`, 'utf8');
  if (logical.length > PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES) throw new PropsArchiveError('too_large', 'research artifact exceeds the output cap');
  const body = gzipSync(logical);
  if (body.length > PROPS_ARCHIVE_MAX_COMPRESSED_BYTES) throw new PropsArchiveError('too_large', 'research artifact exceeds the object cap');
  return { body, sha256: sha256Buffer(body), logicalBytes: logical.length };
}

async function decodeResearch(body: Buffer, expectedSha256: string): Promise<ResearchArtifact> {
  if (sha256Buffer(body) !== expectedSha256) throw new PropsArchiveError('corrupt', 'research object checksum does not match');
  const text = (await gunzipBounded(body, PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES)).toString('utf8');
  let artifact: ResearchArtifact;
  try {
    artifact = JSON.parse(text) as ResearchArtifact;
  } catch {
    throw new PropsArchiveError('corrupt', 'research object is not json');
  }
  if (artifact.schema !== PROPS_RESEARCH_SCHEMA) throw new PropsArchiveError('unsupported_schema', 'research schema is unsupported');
  const provenance = artifact.provenance ?? 'verified_observations';
  if (provenance === 'relational_copy') {
    if (artifact.sourceObjectSha256 || artifact.sourceObservationChecksum) {
      throw new PropsArchiveError('incomplete', 'a relational copy must not invent observation provenance');
    }
  } else if (!artifact.sourceObjectSha256 || !artifact.sourceObservationChecksum) {
    throw new PropsArchiveError('incomplete', 'research artifact is missing its source observation evidence');
  }
  if (researchChecksum(artifact.closing) !== artifact.closingChecksum || researchChecksum(artifact.firstSeen) !== artifact.firstSeenChecksum) {
    throw new PropsArchiveError('corrupt', 'research checksum does not match the rows');
  }
  return artifact;
}

export async function publishResearchArtifact(
  store: PropsObjectStore,
  artifact: ResearchArtifact
): Promise<{ status: 'created' | 'idempotent' | 'revised'; requests: number; compressedBytes: number; logicalBytes: number }> {
  const encoded = encodeResearchArtifact(artifact);
  const key = researchObjectKey(artifact.gameId, encoded.sha256);
  let requests = 1;
  const put = await store.putIfAbsent(key, encoded.body, 'application/gzip');
  if (put === 'exists') {
    requests += 1;
    const existing = await store.get(key, PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
    if (!existing || sha256Buffer(existing.body) !== encoded.sha256) {
      throw new PropsArchiveError('conflict', 'a research object key already holds different bytes');
    }
  }
  const pointer: ResearchPointer = {
    schema: PROPS_RESEARCH_SCHEMA,
    gameId: artifact.gameId,
    objectKey: key,
    objectSha256: encoded.sha256,
    sourceObjectSha256: artifact.sourceObjectSha256,
    sourceObservationChecksum: artifact.sourceObservationChecksum,
    provenance: artifact.provenance,
    sourceCoverage: artifact.sourceCoverage,
    closingCount: artifact.closingCount,
    firstSeenCount: artifact.firstSeenCount,
    closingChecksum: artifact.closingChecksum,
    firstSeenChecksum: artifact.firstSeenChecksum,
    completeness: artifact.completeness,
    origin: artifact.origin,
  };
  const pointerBody = Buffer.from(`${JSON.stringify(pointer)}\n`, 'utf8');
  const pointerKey = researchPointerKey(artifact.gameId);
  requests += 1;
  const current = await store.get(pointerKey, PROPS_ARCHIVE_MAX_POINTER_BYTES);
  if (!current) {
    requests += 1;
    const created = await store.putPointer(pointerKey, pointerBody, { ifNoneMatch: '*' });
    if (created === 'conflict') throw new PropsArchiveError('conflict', 'a research pointer was created concurrently');
    return { status: 'created', requests, compressedBytes: encoded.body.length, logicalBytes: encoded.logicalBytes };
  }
  let previous: ResearchPointer;
  try {
    previous = JSON.parse(current.body.toString('utf8')) as ResearchPointer;
  } catch {
    throw new PropsArchiveError('corrupt', 'research pointer is not json');
  }
  if (previous.objectSha256 === encoded.sha256) {
    return { status: 'idempotent', requests, compressedBytes: encoded.body.length, logicalBytes: encoded.logicalBytes };
  }
  if (previous.origin === 'preserved' && artifact.origin === 'derived') {
    throw new PropsArchiveError('conflict', 'a preserved research artifact cannot be replaced by a recomputation');
  }
  if (previous.origin === 'preserved' && artifact.origin === 'preserved') {
    throw new PropsArchiveError('conflict', 'a preserved research artifact is not replaced');
  }
  if (previous.sourceObjectSha256 && previous.sourceObjectSha256 === artifact.sourceObjectSha256) {
    throw new PropsArchiveError('conflict', 'the same observation archive produced two research artifacts');
  }
  requests += 1;
  const replaced = await store.putPointer(pointerKey, pointerBody, { ifMatch: current.etag });
  if (replaced === 'conflict') throw new PropsArchiveError('conflict', 'the research pointer changed before it could move');
  return { status: 'revised', requests, compressedBytes: encoded.body.length, logicalBytes: encoded.logicalBytes };
}

export async function readResearchArtifact(
  store: PropsObjectStore,
  gameId: string
): Promise<{ artifact: ResearchArtifact; requests: number; bytes: number }> {
  let requests = 1;
  let bytes = 0;
  const pointerObject = await store.get(researchPointerKey(gameId), PROPS_ARCHIVE_MAX_POINTER_BYTES);
  if (!pointerObject) throw new PropsArchiveError('missing', 'no published research archive for this game');
  bytes += pointerObject.body.length;
  const pointer = JSON.parse(pointerObject.body.toString('utf8')) as ResearchPointer;
  if (pointer.schema !== PROPS_RESEARCH_SCHEMA) throw new PropsArchiveError('unsupported_schema', 'research pointer schema is unsupported');
  if (pointer.gameId !== gameId) throw new PropsArchiveError('corrupt', 'research pointer names another game');
  const provenance = pointer.provenance ?? (pointer.origin === 'preserved' ? 'relational_copy' : 'verified_observations');
  if (provenance === 'relational_copy' && (pointer.sourceObjectSha256 || pointer.sourceObservationChecksum)) {
    throw new PropsArchiveError('incomplete', 'a relational copy must not invent observation provenance');
  }
  if (provenance !== 'relational_copy' && !pointer.sourceObjectSha256) {
    throw new PropsArchiveError('incomplete', 'research pointer is missing source observation evidence');
  }
  requests += 1;
  const object = await store.get(pointer.objectKey, PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
  if (!object) throw new PropsArchiveError('incomplete', 'the published research object is missing');
  bytes += object.body.length;
  const artifact = await decodeResearch(object.body, pointer.objectSha256);
  if (artifact.closingCount !== pointer.closingCount || artifact.firstSeenCount !== pointer.firstSeenCount) {
    throw new PropsArchiveError('incomplete', 'research counts do not match the pointer');
  }
  if (artifact.sourceObjectSha256 !== pointer.sourceObjectSha256 || artifact.sourceObservationChecksum !== pointer.sourceObservationChecksum) {
    throw new PropsArchiveError('corrupt', 'research artifact is not bound to the published source');
  }
  if (provenance !== 'relational_copy') {
    requests += 1;
    const source = await store.get(propsObjectKey(Number(gameId), pointer.sourceObjectSha256 ?? ''), PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
    if (!source) throw new PropsArchiveError('incomplete', 'the source observation archive is missing');
    bytes += source.body.length;
    if (sha256Buffer(source.body) !== pointer.sourceObjectSha256) {
      throw new PropsArchiveError('corrupt', 'the source observation archive does not match the research pointer');
    }
  }
  return { artifact, requests, bytes };
}

export function researchLogicalBytes(artifact: ResearchArtifact): number {
  return Buffer.byteLength(`${artifact.closing.map(researchLineText).join('\n')}\n${artifact.firstSeen.map(researchLineText).join('\n')}`, 'utf8');
}
