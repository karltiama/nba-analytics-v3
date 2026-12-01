import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { MemoryPropsObjectStore, PropsArchiveError } from '@/lib/historical/props-observation-archive';
import { sha256Buffer } from '@/lib/historical/props-observation';
import { evaluateOperatorCoverage, recoverAttempt } from '@/lib/historical/props-coverage';
import { authorizeArchiveTarget, assertReviewedCanaryPlan, parseArchiveArgs } from '@/lib/historical/props-archive-operator';
import { assertArchivalTarget, assertCanarySource, s3CanaryObjectStore, type CanaryAuthorization } from '@/lib/historical/props-canary-authorization';
import { SNAPSHOT_COLUMNS, SNAPSHOT_UDTS, assertRelationContract } from '@/lib/historical/props-source-restoration';
import {
  publishRestoration,
  readRestoration,
  restorationPointerKey,
  rollbackRestorationPointer,
} from '@/lib/historical/props-source-archive';
import {
  RESTORATION_MAX_ROWS,
  SNAPSHOT_COLUMNS,
  buildRestorationArtifact,
  decodeRestoration,
  encodeRestoration,
} from '@/lib/historical/props-source-restoration';

const blank = (width: number, gameId: string): string[] => Array.from({ length: width }, () => gameId);

function artifact(gameId = '940001') {
  return buildRestorationArtifact({
    gameId,
    snapshots: [],
    closing: [blank(16, gameId)],
    firstSeen: [blank(16, gameId)],
  });
}

describe('historical archive operator safety', () => {
  it('refuses production, every game, and a second game id', async () => {
    expect(() => parseArchiveArgs(['--target', 'isolated', '--game', '*', '--plan'])).toThrow(/all-games/);
    expect(() => parseArchiveArgs(['--target', 'isolated', '--game', '1', '--game', '2', '--plan'])).toThrow(/one game/);
    expect(parseArchiveArgs(['--target', 'isolated', '--game', '940001', '--plan']).mode).toBe('plan');
    expect(() => authorizeArchiveTarget({ target: 'production', bucket: 'court-context-storage-it', host: '127.0.0.1' })).toThrow(/not authorized/);
    expect(() => authorizeArchiveTarget({ target: 'isolated', bucket: 'nba-analytics-data-260029269390', host: '127.0.0.1' })).toThrow(/production bucket/);
    expect(() => authorizeArchiveTarget({ target: 'isolated', bucket: 'court-context-storage-it', host: 'db.example.supabase.co' })).toThrow(/not authorized/);
    expect(authorizeArchiveTarget({ target: 'isolated', bucket: 'court-context-storage-it', host: '127.0.0.1' })).toBe('isolated');
    expect(() => assertRelationContract(
      SNAPSHOT_COLUMNS.map((name, index) => ({ name, udt: SNAPSHOT_UDTS[index] ?? '' })),
      SNAPSHOT_COLUMNS,
      SNAPSHOT_UDTS
    )).not.toThrow();
    expect(() => assertRelationContract(
      [...SNAPSHOT_COLUMNS.map((name, index) => ({ name, udt: SNAPSHOT_UDTS[index] ?? '' })), { name: 'extra', udt: 'text' }],
      SNAPSHOT_COLUMNS,
      SNAPSHOT_UDTS
    )).toThrow(/schema changed/);
    expect(() => assertReviewedCanaryPlan({
      planChecksum: 'abc',
      liveChecksum: 'def',
      expiresAt: '2026-12-02T00:00:00.000Z',
      now: '2026-12-01T00:00:00.000Z',
    })).toThrow(/reviewed plan/);
    expect(() => assertReviewedCanaryPlan({
      planChecksum: 'abc',
      liveChecksum: 'abc',
      expiresAt: '2026-12-01T00:00:00.000Z',
      now: '2026-12-02T00:00:00.000Z',
    })).toThrow(/expired/);
    expect(() => assertArchivalTarget('production')).toThrow(/not authorized/);
    expect(assertArchivalTarget('isolated')).toBe('isolated');
    const authorization = {
      gameId: '21717922',
      commit: 'a'.repeat(40),
      account: '260029269390',
      bucket: 'nba-analytics-data-260029269390',
      prefix: 'historical-props/schema=props-source-restoration.v1/game=21717922/',
      roleArn: 'arn:aws:iam::260029269390:role/court-context-props-archive-canary',
      snapshotCount: 6067,
      closingCount: 862,
      firstSeenCount: 862,
      sourceChecksum: 'b'.repeat(64),
      plannedAt: '2026-12-01T04:00:00.000Z',
      expiresAt: '2026-12-01T04:20:00.000Z',
      maxRows: 20000,
      maxLogicalBytes: 8000000,
      maxCompressedBytes: 2000000,
      maxPointerBytes: 65536,
      maxS3Attempts: 20,
      maxDbTransferBytes: 32000000,
    } satisfies CanaryAuthorization;
    expect(() => assertCanarySource(authorization, { snapshotCount: 6067, closingCount: 862, firstSeenCount: 862, checksum: 'c'.repeat(64) }, '2026-12-01T04:05:00.000Z', authorization.commit)).toThrow(/reviewed plan/);
    expect(() => assertCanarySource({ ...authorization, expiresAt: '2026-12-01T05:00:00.000Z' }, { snapshotCount: 6067, closingCount: 862, firstSeenCount: 862, checksum: authorization.sourceChecksum }, '2026-12-01T04:05:00.000Z', authorization.commit)).toThrow(/30 minutes/);
    const log = { used: 0, calls: [] };
    const store = s3CanaryObjectStore({ send() { throw new Error('sent'); } } as never, authorization.bucket, log);
    await expect(store.putIfAbsent('historical-props/schema=props-observations.v1/game=21717922/objects/x', Buffer.from('a'), 'text/plain')).rejects.toThrow(/outside game/);
    expect(log.used).toBe(0);
  });

  it('keeps an omitted or failed pull incomplete, and recovers only the same pull id', () => {
    const recorded = [
      { pullRunId: '1', coverage: 'archived' as const },
      { pullRunId: '2', coverage: 'failed' as const },
    ];
    const omitted = evaluateOperatorCoverage({ databaseAttempts: recorded, claimedPlan: ['1'], claimedPullIds: ['1'] });
    expect(omitted.status).toBe('incomplete');
    expect(omitted.omittedFromCaller).toContain('2');
    const stillFailed = evaluateOperatorCoverage({
      databaseAttempts: [...recorded, { pullRunId: '3', coverage: 'archived' }],
      claimedPlan: ['1', '2', '3'],
      claimedPullIds: ['1', '2', '3'],
    });
    expect(stillFailed.unrecoverableGapIds).toEqual(['2']);
    expect(stillFailed.status).toBe('incomplete');
    const recovered = evaluateOperatorCoverage({
      databaseAttempts: recoverAttempt(recorded, '2'),
      claimedPlan: ['1', '2'],
      claimedPullIds: ['1', '2'],
    });
    expect(recovered.status).toBe('complete');
    expect(recovered.recoveredPullIds).toEqual(['1', '2']);
  });

  it('does not publish a success pointer when the pointer write fails', async () => {
    const store = new MemoryPropsObjectStore();
    store.putPointer = async () => {
      throw new Error('pointer write failed');
    };
    await expect(publishRestoration(store, artifact(), { coverageComplete: true })).rejects.toThrow(/pointer write failed/);
    expect(store.objects.has(restorationPointerKey('940001'))).toBe(false);
    expect([...store.objects.keys()].some((key) => key.includes('/objects/'))).toBe(true);
    await expect(readRestoration(store, '940001')).rejects.toBeInstanceOf(PropsArchiveError);
  });

  it('retries the same bytes, refuses a changed copy, and rolls back only against the current etag', async () => {
    const store = new MemoryPropsObjectStore();
    const body = artifact();
    const first = await publishRestoration(store, body, { coverageComplete: false });
    expect(first.status).toBe('created');
    expect(first.pointer.coverageComplete).toBe(false);
    const again = await publishRestoration(store, body, { coverageComplete: false });
    expect(again.status).toBe('idempotent');
    const changed = buildRestorationArtifact({
      gameId: '940001',
      snapshots: [],
      closing: [blank(16, 'changed')],
      firstSeen: [blank(16, '940001')],
    });
    await expect(publishRestoration(store, changed, { coverageComplete: false })).rejects.toThrow(/not replaced/);
    const current = await store.get(restorationPointerKey('940001'), 65_536);
    expect(current).not.toBeNull();
    const remembered = current!.etag;
    await store.putPointer(restorationPointerKey('940001'), Buffer.from('{"newer":true}\n'), { ifMatch: remembered });
    expect(await rollbackRestorationPointer(store, '940001', current!.body, remembered)).toBe('conflict');
    const latest = await store.get(restorationPointerKey('940001'), 65_536);
    expect(await rollbackRestorationPointer(store, '940001', current!.body, latest!.etag)).toBe('restored');
    const read = await readRestoration(store, '940001');
    expect(read.artifact.closing.rows).toEqual(body.closing.rows);
    expect(read.pointer.provenance).toBe('relational_copy');
    expect(read.pointer.sourceCoverage).toBe('unavailable');
  });

  it('rejects a corrupt object, an unsupported schema, a missing object, and an oversized extract', async () => {
    const encoded = encodeRestoration(artifact('940003'));
    const flipped = Buffer.from(encoded.body);
    flipped[flipped.length - 1] ^= 0xff;
    await expect(decodeRestoration(flipped, encoded.sha256)).rejects.toThrow(/checksum/);
    const unsupported = gzipSync(Buffer.from(`${JSON.stringify({ schema: 'props-source-restoration.v0' })}\n`));
    await expect(decodeRestoration(unsupported, sha256Buffer(unsupported))).rejects.toThrow(/unsupported/);
    await expect(readRestoration(new MemoryPropsObjectStore(), '940003')).rejects.toThrow(/no published restoration/);
    const tooMany = Array.from({ length: RESTORATION_MAX_ROWS + 1 }, () => Array.from({ length: SNAPSHOT_COLUMNS.length }, () => null));
    expect(() => buildRestorationArtifact({ gameId: '1', snapshots: tooMany, closing: [], firstSeen: [] })).toThrow(/row count/);
  });
});
