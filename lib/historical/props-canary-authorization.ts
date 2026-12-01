/**
 * One production game, one prefix, one reviewed plan.
 * `--target production` stays refused. This contract cannot name another game.
 */

import type { S3Client } from '@aws-sdk/client-s3';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { PropsArchiveError, type PropsObjectGet, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import type { CoverageLedger } from '@/lib/historical/props-coverage';

export const CANARY_GAME_ID = '21717922';
export const CANARY_ACCOUNT = '260029269390';
export const CANARY_BUCKET = 'nba-analytics-data-260029269390';
export const CANARY_PREFIX = 'historical-props/schema=props-source-restoration.v1/game=21717922/';
export const CANARY_ROLE_ARN = 'arn:aws:iam::260029269390:role/court-context-props-archive-canary';
export const CANARY_SNAPSHOT_COUNT = 6067;
export const CANARY_CLOSING_COUNT = 862;
export const CANARY_FIRST_SEEN_COUNT = 862;
export const CANARY_MAX_ROWS = 20_000;
export const CANARY_MAX_LOGICAL_BYTES = 8_000_000;
export const CANARY_MAX_COMPRESSED_BYTES = 2_000_000;
export const CANARY_MAX_POINTER_BYTES = 65_536;
export const CANARY_MAX_S3_ATTEMPTS = 20;
export const CANARY_MAX_DB_TRANSFER_BYTES = 32_000_000;
export const CANARY_MAX_AUTHORIZATION_MS = 30 * 60 * 1000;

export type CanaryAuthorization = {
  gameId: typeof CANARY_GAME_ID;
  commit: string;
  account: typeof CANARY_ACCOUNT;
  bucket: typeof CANARY_BUCKET;
  prefix: typeof CANARY_PREFIX;
  roleArn: typeof CANARY_ROLE_ARN;
  snapshotCount: typeof CANARY_SNAPSHOT_COUNT;
  closingCount: typeof CANARY_CLOSING_COUNT;
  firstSeenCount: typeof CANARY_FIRST_SEEN_COUNT;
  sourceChecksum: string;
  plannedAt: string;
  expiresAt: string;
  maxRows: typeof CANARY_MAX_ROWS;
  maxLogicalBytes: typeof CANARY_MAX_LOGICAL_BYTES;
  maxCompressedBytes: typeof CANARY_MAX_COMPRESSED_BYTES;
  maxPointerBytes: typeof CANARY_MAX_POINTER_BYTES;
  maxS3Attempts: typeof CANARY_MAX_S3_ATTEMPTS;
  maxDbTransferBytes: typeof CANARY_MAX_DB_TRANSFER_BYTES;
};

export type CanaryS3Log = {
  used: number;
  calls: Array<{ op: string; status: number | null; requestId: string | null; versionId: string | null; etag: string | null }>;
};

export function assertArchivalTarget(target: string): 'isolated' | 'canary' {
  if (target === 'isolated') return 'isolated';
  if (target === 'canary') return 'canary';
  throw new PropsArchiveError('not_covered', 'production archival is not authorized');
}

export function assertCanaryAuthorization(input: CanaryAuthorization, now: string, commit: string): void {
  if (input.gameId !== CANARY_GAME_ID) throw new PropsArchiveError('not_covered', 'canary authorization names another game');
  if (input.account !== CANARY_ACCOUNT || input.bucket !== CANARY_BUCKET || input.prefix !== CANARY_PREFIX) {
    throw new PropsArchiveError('not_covered', 'canary authorization names another destination');
  }
  if (input.roleArn !== CANARY_ROLE_ARN) throw new PropsArchiveError('not_covered', 'canary authorization names another role');
  if (!/^[0-9a-f]{40}$/.test(input.commit) || input.commit !== commit) {
    throw new PropsArchiveError('not_covered', 'canary authorization does not match the reviewed commit');
  }
  if (!/^[0-9a-f]{64}$/.test(input.sourceChecksum)) throw new PropsArchiveError('corrupt', 'canary source checksum is invalid');
  if (input.snapshotCount !== CANARY_SNAPSHOT_COUNT || input.closingCount !== CANARY_CLOSING_COUNT || input.firstSeenCount !== CANARY_FIRST_SEEN_COUNT) {
    throw new PropsArchiveError('not_covered', 'canary authorization counts differ from the reviewed game');
  }
  if (
    input.maxRows !== CANARY_MAX_ROWS
    || input.maxLogicalBytes !== CANARY_MAX_LOGICAL_BYTES
    || input.maxCompressedBytes !== CANARY_MAX_COMPRESSED_BYTES
    || input.maxPointerBytes !== CANARY_MAX_POINTER_BYTES
    || input.maxS3Attempts !== CANARY_MAX_S3_ATTEMPTS
    || input.maxDbTransferBytes !== CANARY_MAX_DB_TRANSFER_BYTES
  ) {
    throw new PropsArchiveError('not_covered', 'canary authorization limits differ from the reviewed game');
  }
  const plannedAt = Date.parse(input.plannedAt);
  const expiresAt = Date.parse(input.expiresAt);
  const current = Date.parse(now);
  if (!Number.isFinite(plannedAt) || !Number.isFinite(expiresAt) || !Number.isFinite(current)) {
    throw new PropsArchiveError('not_covered', 'canary authorization expiry is invalid');
  }
  if (expiresAt <= plannedAt || expiresAt - plannedAt > CANARY_MAX_AUTHORIZATION_MS) {
    throw new PropsArchiveError('not_covered', 'canary authorization expiry exceeds 30 minutes');
  }
  if (current >= expiresAt) throw new PropsArchiveError('not_covered', 'canary authorization has expired');
}

export function assertCanarySource(
  authorization: CanaryAuthorization,
  live: { snapshotCount: number; closingCount: number; firstSeenCount: number; checksum: string },
  now: string,
  commit: string
): void {
  assertCanaryAuthorization(authorization, now, commit);
  if (
    live.snapshotCount !== authorization.snapshotCount
    || live.closingCount !== authorization.closingCount
    || live.firstSeenCount !== authorization.firstSeenCount
  ) {
    throw new PropsArchiveError('conflict', 'source counts differ from the reviewed plan');
  }
  if (live.checksum !== authorization.sourceChecksum) {
    throw new PropsArchiveError('conflict', 'source checksum differs from the reviewed plan');
  }
}

export function assertCanaryCoverage(coverage: CoverageLedger): void {
  if (coverage.status !== 'incomplete' || !coverage.unrecoverableGapIds.includes('579') || !coverage.recoveredPullIds.includes('580')) {
    throw new PropsArchiveError('not_covered', `canary coverage does not retain the failed pull: gaps=${coverage.unrecoverableGapIds.join(',')} recovered=${coverage.recoveredPullIds.join(',')}`);
  }
}

export function chargeDbTransfer(budget: { used: number }, bytes: number): void {
  if (!Number.isInteger(bytes) || bytes < 0 || budget.used + bytes > CANARY_MAX_DB_TRANSFER_BYTES) {
    throw new PropsArchiveError('too_large', 'canary database transfer budget is exhausted');
  }
  budget.used += bytes;
}

export function s3CanaryObjectStore(client: S3Client, bucket: string, log: CanaryS3Log): PropsObjectStore {
  if (bucket !== CANARY_BUCKET) throw new PropsArchiveError('not_covered', 'canary archive refuses a different bucket');
  const guard = (key: string): void => {
    if (!key.startsWith(CANARY_PREFIX)) throw new PropsArchiveError('not_covered', 'canary archive refuses a key outside game 21717922');
  };
  const reserve = (op: string): number => {
    if (log.used + 1 > CANARY_MAX_S3_ATTEMPTS) throw new PropsArchiveError('too_large', 'canary S3 attempt budget is exhausted');
    log.used += 1;
    log.calls.push({ op, status: null, requestId: null, versionId: null, etag: null });
    return log.calls.length - 1;
  };
  const finish = (index: number, outcome: { status?: number; requestId?: string; versionId?: string; etag?: string }): void => {
    const call = log.calls[index];
    if (!call) return;
    call.status = outcome.status ?? null;
    call.requestId = outcome.requestId ?? null;
    call.versionId = outcome.versionId ?? null;
    call.etag = outcome.etag ?? null;
  };
  return {
    async putIfAbsent(key, body, contentType) {
      guard(key);
      const index = reserve('put-object');
      try {
        const out = await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          IfNoneMatch: '*',
          ChecksumAlgorithm: 'SHA256',
        }));
        finish(index, { status: out.$metadata.httpStatusCode, requestId: out.$metadata.requestId, versionId: out.VersionId, etag: out.ETag });
        return 'created';
      } catch (err) {
        finish(index, metadataOf(err));
        if (isPrecondition(err)) return 'exists';
        throw err;
      }
    },
    async putPointer(key, body, match) {
      guard(key);
      const index = reserve('put-pointer');
      try {
        const out = await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json',
          ChecksumAlgorithm: 'SHA256',
          ...('ifNoneMatch' in match ? { IfNoneMatch: '*' } : { IfMatch: match.ifMatch }),
        }));
        finish(index, { status: out.$metadata.httpStatusCode, requestId: out.$metadata.requestId, versionId: out.VersionId, etag: out.ETag });
        return 'created';
      } catch (err) {
        finish(index, metadataOf(err));
        if (isPrecondition(err)) return 'conflict';
        throw err;
      }
    },
    async get(key, maxBytes) {
      guard(key);
      const index = reserve('get');
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: 'ENABLED' }));
        finish(index, { status: out.$metadata.httpStatusCode, requestId: out.$metadata.requestId, versionId: out.VersionId, etag: out.ETag });
        if (!out.Body) return null;
        if (out.ContentLength != null && out.ContentLength > maxBytes) throw new PropsArchiveError('too_large', 'object content length exceeds the cap');
        const bytes = Buffer.from(await out.Body.transformToByteArray());
        if (bytes.length > maxBytes) throw new PropsArchiveError('too_large', 'object body exceeds the cap');
        const found: PropsObjectGet = { body: bytes, etag: out.ETag ?? '', contentType: out.ContentType, checksumSha256: out.ChecksumSHA256 };
        return found;
      } catch (err) {
        finish(index, metadataOf(err));
        if (isMissing(err)) return null;
        throw err;
      }
    },
  };
}

function metadataOf(err: unknown): { status?: number; requestId?: string; versionId?: string; etag?: string } {
  const meta = (err as { $metadata?: { httpStatusCode?: number; requestId?: string } }).$metadata;
  return { status: meta?.httpStatusCode, requestId: meta?.requestId };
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
