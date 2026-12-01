/**
 * Publish verified offline restoration bytes to the production bucket.
 * Create-only. A different preserved body is a conflict and is not replaced.
 * Game 21717922 is refused. This module does not open a database connection.
 */

import { gunzipBounded, PropsArchiveError } from '@/lib/historical/props-observation-archive';
import {
  PROPS_ARCHIVE_MAX_COMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_OBSERVATIONS,
  PROPS_ARCHIVE_MAX_POINTER_BYTES,
  sha256Buffer,
} from '@/lib/historical/props-observation';
import { PROPS_SOURCE_RESTORATION_SCHEMA, decodeRestoration, restorationChecksum, type SourceRestorationArtifact } from '@/lib/historical/props-source-restoration';
import { PROPS_RESTORATION_PREFIX, restorationObjectKey, restorationPointerKey, type RestorationPointer } from '@/lib/historical/props-source-archive';

export const OFFLINE_PUBLICATION_ROLE = 'court-context-props-offline-publication';
export const OFFLINE_PUBLICATION_ROLE_ARN = 'arn:aws:iam::260029269390:role/court-context-props-offline-publication';
export const OFFLINE_PUBLICATION_ACCOUNT = '260029269390';
export const OFFLINE_PUBLICATION_BUCKET = 'nba-analytics-data-260029269390';
export const OFFLINE_PUBLICATION_EXTERNAL_ID = 'm10f-offline-publication';
export const OFFLINE_PUBLICATION_REGION = 'us-east-1';
export const PUBLICATION_CANARY_GAME_ID = '21717922';
export const PUBLICATION_BACKUP_ID = 'cc-pg-logical-20261114T191459Z';
export const PUBLICATION_BACKUP_SHA256 = '5794d3c86dc6bd154dbaa41d652d8329d6307f8b3ea87996db081d22da4e9cad';
export const PUBLICATION_CANARY_CHECKSUM = '6233354c2f2cdcb56b628ade0cfd59cad92b064c22f233010b177f1e1d84fe93';

export const EXPECTED_PUBLICATION = {
  games: 235,
  snapshotCount: 1_205_979,
  closingCount: 181_118,
  firstSeenCount: 87_032,
  records: 1_474_129,
  compressedBytes: 55_831_743,
  logicalBytes: 433_039_413,
} as const;

export const EXPECTED_RESTORATION = {
  games: 236,
  snapshotCount: 1_212_046,
  closingCount: 181_980,
  firstSeenCount: 87_894,
  records: 1_481_920,
} as const;

export const PUBLICATION_LIMITS = {
  initialGames: 3,
  maxGamesPerBatch: 10,
  maxCompressedBytes: PROPS_ARCHIVE_MAX_COMPRESSED_BYTES,
  maxLogicalBytes: PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  maxPointerBytes: PROPS_ARCHIVE_MAX_POINTER_BYTES,
  maxRows: PROPS_ARCHIVE_MAX_OBSERVATIONS,
  maxUploadBytes: 70_000_000,
  maxRequests: 3_000,
  maxRetrievalBytes: 150_000_000,
} as const;

const POPULATIONS = new Set([
  'retained_postgres_inventory',
  'additional_historical_snapshots',
  'retained_research',
  'verified_production_canary',
]);

export type OfflineJournalEntry = {
  gameId: string;
  status: 'verified' | 'blocked';
  checksum: string;
  snapshotCount: number;
  closingCount: number;
  firstSeenCount: number;
  logicalBytes: number;
  compressedBytes: number;
  checksumsMatch: boolean;
  population: string;
};

export type BackupProvenance = {
  backupId: typeof PUBLICATION_BACKUP_ID;
  backupSha256: typeof PUBLICATION_BACKUP_SHA256;
  gameId: string;
  snapshotCount: number;
  closingCount: number;
  firstSeenCount: number;
  snapshotChecksum: string;
  closingChecksum: string;
  firstSeenChecksum: string;
  checksum: string;
  objectSha256: string;
  objectKey: string;
  productionReconciliation: 'not performed';
  sourceCoverage: 'unavailable';
};

export type PublicationBudget = {
  uploadBytes: number;
  retrievalBytes: number;
  requests: number;
  limits: {
    maxUploadBytes: number;
    maxRequests: number;
    maxRetrievalBytes: number;
  };
};

export type PutOutcome =
  | { kind: 'created'; httpStatus: number; versionId: string | null; etag: string | null }
  | { kind: 'conflict-409'; httpStatus: 409 }
  | { kind: 'precondition-412'; httpStatus: 412 };

export type GetOutcome = {
  body: Buffer;
  httpStatus: number;
  versionId: string | null;
  etag: string | null;
};

export type PublicationStore = {
  putCreateOnly(key: string, body: Buffer, contentType: string): Promise<PutOutcome>;
  getObject(key: string, maxBytes: number): Promise<GetOutcome>;
};

export type PublicationRecord = {
  gameId: string;
  population: string;
  checksum: string;
  objectSha256: string;
  objectKey: string;
  provenanceKey: string;
  provenanceSha256: string;
  pointerKey: string;
  snapshotCount: number;
  closingCount: number;
  firstSeenCount: number;
  logicalBytes: number;
  compressedBytes: number;
  objectVersionId: string | null;
  provenanceVersionId: string | null;
  pointerVersionId: string | null;
  objectPut: PutOutcome['kind'];
  provenancePut: PutOutcome['kind'];
  pointerPut: PutOutcome['kind'];
};

export function createPublicationBudget(limits: PublicationBudget['limits'] = PUBLICATION_LIMITS): PublicationBudget {
  return { uploadBytes: 0, retrievalBytes: 0, requests: 0, limits };
}

export function reserveUpload(budget: PublicationBudget, bytes: number): void {
  reserve(budget, 'uploadBytes', bytes, budget.limits.maxUploadBytes, 'publication upload budget is exhausted');
}

export function reserveRetrieval(budget: PublicationBudget, bytes: number): void {
  reserve(budget, 'retrievalBytes', bytes, budget.limits.maxRetrievalBytes, 'publication retrieval budget is exhausted');
}

export function reserveRequest(budget: PublicationBudget): void {
  reserve(budget, 'requests', 1, budget.limits.maxRequests, 'publication request budget is exhausted');
}

function reserve(
  budget: PublicationBudget,
  field: 'uploadBytes' | 'retrievalBytes' | 'requests',
  bytes: number,
  cap: number,
  message: string
): void {
  if (!Number.isInteger(bytes) || bytes < 0 || budget[field] + bytes > cap) {
    throw new PropsArchiveError('too_large', message);
  }
  budget[field] += bytes;
}

export function assertPublicationIdentity(arn: string): void {
  const prefix = `arn:aws:sts::${OFFLINE_PUBLICATION_ACCOUNT}:assumed-role/${OFFLINE_PUBLICATION_ROLE}/`;
  if (!arn.startsWith(prefix)) throw new PropsArchiveError('not_covered', 'publication writes require the restricted role');
}

export function classifyS3Failure(status: number | undefined, name: string): 'conflict-409' | 'precondition-412' | 'denied' | 'absent' | 'other' {
  if (status === 403 || name === 'AccessDenied' || name === 'Forbidden') return 'denied';
  if (status === 409 || name === 'ConditionalRequestConflict') return 'conflict-409';
  if (status === 412 || name === 'PreconditionFailed') return 'precondition-412';
  if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') return 'absent';
  return 'other';
}

export function parseOfflineJournal(text: string): OfflineJournalEntry[] {
  const entries: OfflineJournalEntry[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = JSON.parse(line) as Partial<OfflineJournalEntry>;
    if (typeof parsed.gameId !== 'string' || !/^[0-9]+$/.test(parsed.gameId)) {
      throw new PropsArchiveError('corrupt', 'offline journal has an invalid game id');
    }
    if (parsed.status !== 'verified' && parsed.status !== 'blocked') {
      throw new PropsArchiveError('corrupt', 'offline journal has an invalid status');
    }
    entries.push({
      gameId: parsed.gameId,
      status: parsed.status,
      checksum: String(parsed.checksum ?? ''),
      snapshotCount: Number(parsed.snapshotCount),
      closingCount: Number(parsed.closingCount),
      firstSeenCount: Number(parsed.firstSeenCount),
      logicalBytes: Number(parsed.logicalBytes),
      compressedBytes: Number(parsed.compressedBytes),
      checksumsMatch: parsed.checksumsMatch === true,
      population: String(parsed.population ?? ''),
    });
  }
  return entries;
}

export function assertPublicationManifest(entries: OfflineJournalEntry[]): OfflineJournalEntry[] {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.gameId)) throw new PropsArchiveError('conflict', 'offline journal repeats a game');
    ids.add(entry.gameId);
    if (entry.status !== 'verified' || entry.checksumsMatch !== true || !/^[0-9a-f]{64}$/.test(entry.checksum)) {
      throw new PropsArchiveError('conflict', `offline journal is not verified for game ${entry.gameId}`);
    }
    if (!POPULATIONS.has(entry.population)) throw new PropsArchiveError('corrupt', `offline journal population is unknown for game ${entry.gameId}`);
    assertEntryCaps(entry);
  }
  const canary = entries.find((entry) => entry.gameId === PUBLICATION_CANARY_GAME_ID);
  if (!canary || canary.population !== 'verified_production_canary' || canary.checksum !== PUBLICATION_CANARY_CHECKSUM) {
    throw new PropsArchiveError('conflict', 'offline journal does not preserve the published canary');
  }
  if (canary.snapshotCount !== 6067 || canary.closingCount !== 862 || canary.firstSeenCount !== 862) {
    throw new PropsArchiveError('conflict', 'offline journal canary counts differ from the published game');
  }
  const publishable = entries.filter((entry) => entry.gameId !== PUBLICATION_CANARY_GAME_ID);
  const totals = countEntries(publishable);
  if (
    publishable.length !== EXPECTED_PUBLICATION.games
    || totals.snapshotCount !== EXPECTED_PUBLICATION.snapshotCount
    || totals.closingCount !== EXPECTED_PUBLICATION.closingCount
    || totals.firstSeenCount !== EXPECTED_PUBLICATION.firstSeenCount
    || totals.snapshotCount + totals.closingCount + totals.firstSeenCount !== EXPECTED_PUBLICATION.records
    || totals.compressedBytes !== EXPECTED_PUBLICATION.compressedBytes
    || totals.logicalBytes !== EXPECTED_PUBLICATION.logicalBytes
  ) {
    throw new PropsArchiveError('conflict', 'offline journal totals differ from the authorized publication');
  }
  return publishable.sort(byGameId);
}

export function nextPublicationBatch(entries: readonly OfflineJournalEntry[], completed: ReadonlySet<string>): OfflineJournalEntry[] {
  const publishable = entries.filter((entry) => entry.gameId !== PUBLICATION_CANARY_GAME_ID).slice().sort(byGameId);
  const initial = initialGames(publishable);
  const initialRemaining = initial.filter((entry) => !completed.has(entry.gameId));
  if (completed.size === 0 || initialRemaining.length > 0) return initialRemaining.length > 0 ? initialRemaining : initial;
  return publishable.filter((entry) => !completed.has(entry.gameId)).slice(0, PUBLICATION_LIMITS.maxGamesPerBatch);
}

export function provenanceKey(gameId: string): string {
  assertPublishableGame(gameId);
  return `${PROPS_RESTORATION_PREFIX}/game=${gameId}/provenance.json`;
}

export function buildBackupProvenance(artifact: SourceRestorationArtifact, objectSha256: string): BackupProvenance {
  assertPublishableGame(artifact.gameId);
  if (!/^[0-9a-f]{64}$/.test(objectSha256)) throw new PropsArchiveError('corrupt', 'restoration object checksum is invalid');
  return {
    backupId: PUBLICATION_BACKUP_ID,
    backupSha256: PUBLICATION_BACKUP_SHA256,
    gameId: artifact.gameId,
    snapshotCount: artifact.snapshots.rowCount,
    closingCount: artifact.closing.rowCount,
    firstSeenCount: artifact.firstSeen.rowCount,
    snapshotChecksum: artifact.snapshots.checksum,
    closingChecksum: artifact.closing.checksum,
    firstSeenChecksum: artifact.firstSeen.checksum,
    checksum: restorationChecksum(artifact),
    objectSha256,
    objectKey: restorationObjectKey(artifact.gameId, objectSha256),
    productionReconciliation: 'not performed',
    sourceCoverage: 'unavailable',
  };
}

export function publicationBoundaryPolicy(): Record<string, unknown> {
  const bucket = `arn:aws:s3:::${OFFLINE_PUBLICATION_BUCKET}`;
  const canary = `${bucket}/${PROPS_RESTORATION_PREFIX}/game=${PUBLICATION_CANARY_GAME_ID}`;
  return {
    Version: '2012-10-17',
    Statement: [
      { Sid: 'DenyCanary', Effect: 'Deny', Action: 's3:*', Resource: [canary, `${canary}/*`] },
      {
        Sid: 'DenyLiveAndOtherPrefixes',
        Effect: 'Deny',
        Action: 's3:*',
        Resource: [
          `${bucket}/current/*`,
          `${bucket}/raw/*`,
          `${bucket}/historical-props/certification/*`,
          `${bucket}/historical-props/schema=props-observations.v1/*`,
          `${bucket}/historical-props/schema=props-research.v1/*`,
        ],
      },
      {
        Sid: 'DenyDeleteAclMultipart',
        Effect: 'Deny',
        Action: [
          's3:DeleteObject',
          's3:DeleteObjectVersion',
          's3:PutObjectAcl',
          's3:CreateMultipartUpload',
          's3:UploadPart',
          's3:UploadPartCopy',
          's3:CompleteMultipartUpload',
          's3:AbortMultipartUpload',
        ],
        Resource: `${bucket}/*`,
      },
      { Sid: 'DenyListBucket', Effect: 'Deny', Action: 's3:ListBucket', Resource: bucket },
    ],
  };
}

export function publicationBatchPolicy(gameIds: readonly string[]): Record<string, unknown> {
  if (gameIds.length < 1 || gameIds.length > PUBLICATION_LIMITS.maxGamesPerBatch) {
    throw new PropsArchiveError('not_covered', 'publication batch is outside the game limit');
  }
  const resources = gameIds.map((gameId) => {
    assertPublishableGame(gameId);
    return `arn:aws:s3:::${OFFLINE_PUBLICATION_BUCKET}/${PROPS_RESTORATION_PREFIX}/game=${gameId}/*`;
  });
  const createOnly = {
    StringEquals: { 's3:if-none-match': '*' },
    Null: { 's3:if-match': 'true' },
  };
  return {
    Version: '2012-10-17',
    Statement: [
      { Sid: 'ReadBatch', Effect: 'Allow', Action: 's3:GetObject', Resource: resources },
      { Sid: 'CreateOnly', Effect: 'Allow', Action: 's3:PutObject', Resource: resources, Condition: createOnly },
      {
        Sid: 'DenyUnlessCreateOnly',
        Effect: 'Deny',
        Action: 's3:PutObject',
        Resource: resources,
        Condition: { StringNotEquals: { 's3:if-none-match': '*' } },
      },
      {
        Sid: 'DenyReplacement',
        Effect: 'Deny',
        Action: 's3:PutObject',
        Resource: resources,
        Condition: { Null: { 's3:if-match': 'false' } },
      },
    ],
  };
}

export function publicationReadPolicy(): Record<string, unknown> {
  const bucket = `arn:aws:s3:::${OFFLINE_PUBLICATION_BUCKET}`;
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'ReadRestoration',
        Effect: 'Allow',
        Action: 's3:GetObject',
        Resource: `${bucket}/${PROPS_RESTORATION_PREFIX}/*`,
      },
      {
        Sid: 'DenyWrites',
        Effect: 'Deny',
        Action: [
          's3:PutObject',
          's3:DeleteObject',
          's3:DeleteObjectVersion',
          's3:PutObjectAcl',
          's3:CreateMultipartUpload',
          's3:UploadPart',
          's3:UploadPartCopy',
          's3:CompleteMultipartUpload',
          's3:AbortMultipartUpload',
        ],
        Resource: `${bucket}/*`,
      },
    ],
  };
}

export async function publishVerifiedGame(input: {
  entry: OfflineJournalEntry;
  body: Buffer;
  store: PublicationStore;
  budget: PublicationBudget;
  allowlist: ReadonlySet<string>;
}): Promise<PublicationRecord> {
  const { entry, body, store, budget, allowlist } = input;
  assertPublishableGame(entry.gameId);
  if (!allowlist.has(entry.gameId)) throw new PropsArchiveError('not_covered', 'publication game is outside the approved batch');
  assertEntryCaps(entry);
  if (body.length !== entry.compressedBytes) throw new PropsArchiveError('conflict', 'local artifact size differs from the journal');
  const objectSha256 = sha256Buffer(body);
  const logical = await gunzipBounded(body, PUBLICATION_LIMITS.maxLogicalBytes);
  if (logical.length !== entry.logicalBytes) throw new PropsArchiveError('conflict', 'local artifact logical size differs from the journal');
  const artifact = await decodeRestoration(body, objectSha256);
  if (artifact.gameId !== entry.gameId) throw new PropsArchiveError('conflict', 'local artifact names another game');
  if (restorationChecksum(artifact) !== entry.checksum) throw new PropsArchiveError('conflict', 'local artifact checksum differs from the journal');
  if (
    artifact.snapshots.rowCount !== entry.snapshotCount
    || artifact.closing.rowCount !== entry.closingCount
    || artifact.firstSeen.rowCount !== entry.firstSeenCount
  ) {
    throw new PropsArchiveError('conflict', 'local artifact counts differ from the journal');
  }
  if (
    artifact.snapshots.rowCount > PUBLICATION_LIMITS.maxRows
    || artifact.closing.rowCount > PUBLICATION_LIMITS.maxRows
    || artifact.firstSeen.rowCount > PUBLICATION_LIMITS.maxRows
  ) {
    throw new PropsArchiveError('too_large', 'local artifact exceeds the row cap');
  }
  const objectKey = restorationObjectKey(entry.gameId, objectSha256);
  const provenance = buildBackupProvenance(artifact, objectSha256);
  const provenanceBody = Buffer.from(`${JSON.stringify(provenance)}\n`, 'utf8');
  const pointerBody = Buffer.from(`${JSON.stringify(pointerFor(artifact, objectSha256))}\n`, 'utf8');
  if (pointerBody.length > PUBLICATION_LIMITS.maxPointerBytes || provenanceBody.length > PUBLICATION_LIMITS.maxPointerBytes) {
    throw new PropsArchiveError('too_large', 'publication pointer exceeds the cap');
  }
  const objectPut = await putAndVerify({
    store,
    budget,
    key: objectKey,
    body,
    contentType: 'application/gzip',
    label: 'restoration object',
  });
  const provenanceObjectKey = provenanceKey(entry.gameId);
  const provenancePut = await putAndVerify({
    store,
    budget,
    key: provenanceObjectKey,
    body: provenanceBody,
    contentType: 'application/json',
    label: 'backup provenance',
  });
  const pointerObjectKey = restorationPointerKey(entry.gameId);
  const pointerPut = await putAndVerify({
    store,
    budget,
    key: pointerObjectKey,
    body: pointerBody,
    contentType: 'application/json',
    label: 'restoration pointer',
  });
  const independent = await readExact(store, budget, objectKey, body.length);
  if (!independent.body.equals(body)) throw new PropsArchiveError('conflict', 'independent restoration object differs from the local artifact');
  return {
    gameId: entry.gameId,
    population: entry.population,
    checksum: entry.checksum,
    objectSha256,
    objectKey,
    provenanceKey: provenanceObjectKey,
    provenanceSha256: sha256Buffer(provenanceBody),
    pointerKey: pointerObjectKey,
    snapshotCount: entry.snapshotCount,
    closingCount: entry.closingCount,
    firstSeenCount: entry.firstSeenCount,
    logicalBytes: entry.logicalBytes,
    compressedBytes: entry.compressedBytes,
    objectVersionId: objectPut.versionId,
    provenanceVersionId: provenancePut.versionId,
    pointerVersionId: pointerPut.versionId,
    objectPut: objectPut.kind,
    provenancePut: provenancePut.kind,
    pointerPut: pointerPut.kind,
  };
}

function pointerFor(artifact: SourceRestorationArtifact, objectSha256: string): RestorationPointer {
  return {
    schema: PROPS_SOURCE_RESTORATION_SCHEMA,
    gameId: artifact.gameId,
    objectKey: restorationObjectKey(artifact.gameId, objectSha256),
    objectSha256,
    snapshotCount: artifact.snapshots.rowCount,
    closingCount: artifact.closing.rowCount,
    firstSeenCount: artifact.firstSeen.rowCount,
    snapshotChecksum: artifact.snapshots.checksum,
    closingChecksum: artifact.closing.checksum,
    firstSeenChecksum: artifact.firstSeen.checksum,
    checksum: restorationChecksum(artifact),
    provenance: 'relational_copy',
    sourceCoverage: 'unavailable',
    coverageComplete: false,
  };
}

async function putAndVerify(input: {
  store: PublicationStore;
  budget: PublicationBudget;
  key: string;
  body: Buffer;
  contentType: string;
  label: string;
}): Promise<{ kind: PutOutcome['kind']; versionId: string | null }> {
  reserveRequest(input.budget);
  reserveUpload(input.budget, input.body.length);
  const put = await input.store.putCreateOnly(input.key, input.body, input.contentType);
  const read = await readExact(input.store, input.budget, input.key, input.body.length);
  if (!read.body.equals(input.body)) {
    throw new PropsArchiveError('conflict', `${input.label} checksum conflict was not overwritten`);
  }
  return { kind: put.kind, versionId: put.kind === 'created' ? put.versionId : read.versionId };
}

async function readExact(store: PublicationStore, budget: PublicationBudget, key: string, bytes: number): Promise<GetOutcome> {
  reserveRequest(budget);
  reserveRetrieval(budget, bytes);
  const read = await store.getObject(key, bytes);
  if (read.body.length !== bytes) throw new PropsArchiveError('conflict', 'published object size differs from the local artifact');
  return read;
}

function assertPublishableGame(gameId: string): void {
  if (!/^[0-9]+$/.test(gameId) || gameId === PUBLICATION_CANARY_GAME_ID) {
    throw new PropsArchiveError('not_covered', 'publication refuses game 21717922 and non-numeric game ids');
  }
}

function assertEntryCaps(entry: OfflineJournalEntry): void {
  if (
    entry.compressedBytes > PUBLICATION_LIMITS.maxCompressedBytes
    || entry.logicalBytes > PUBLICATION_LIMITS.maxLogicalBytes
    || entry.snapshotCount > PUBLICATION_LIMITS.maxRows
    || entry.closingCount > PUBLICATION_LIMITS.maxRows
    || entry.firstSeenCount > PUBLICATION_LIMITS.maxRows
  ) {
    throw new PropsArchiveError('too_large', `game ${entry.gameId} exceeds a publication cap`);
  }
}

function countEntries(entries: readonly OfflineJournalEntry[]): {
  snapshotCount: number;
  closingCount: number;
  firstSeenCount: number;
  compressedBytes: number;
  logicalBytes: number;
} {
  return entries.reduce((sum, entry) => ({
    snapshotCount: sum.snapshotCount + entry.snapshotCount,
    closingCount: sum.closingCount + entry.closingCount,
    firstSeenCount: sum.firstSeenCount + entry.firstSeenCount,
    compressedBytes: sum.compressedBytes + entry.compressedBytes,
    logicalBytes: sum.logicalBytes + entry.logicalBytes,
  }), { snapshotCount: 0, closingCount: 0, firstSeenCount: 0, compressedBytes: 0, logicalBytes: 0 });
}

function initialGames(entries: readonly OfflineJournalEntry[]): OfflineJournalEntry[] {
  const retained = entries.find((entry) => entry.population === 'retained_postgres_inventory');
  const additional = entries.find((entry) => entry.population === 'additional_historical_snapshots');
  const research = entries.find((entry) => entry.population === 'retained_research');
  if (!retained || !additional || !research) throw new PropsArchiveError('not_covered', 'publication initial batch is missing a required population');
  return [retained, additional, research];
}

function byGameId(left: OfflineJournalEntry, right: OfflineJournalEntry): number {
  return Number(left.gameId) - Number(right.gameId);
}
