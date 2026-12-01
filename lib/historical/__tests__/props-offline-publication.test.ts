import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PropsArchiveError } from '@/lib/historical/props-observation-archive';
import {
  CLOSING_COLUMNS,
  FIRST_SEEN_COLUMNS,
  SNAPSHOT_COLUMNS,
  buildRestorationArtifact,
  encodeRestoration,
  restorationChecksum,
  type RestorationCell,
} from '@/lib/historical/props-source-restoration';
import {
  EXPECTED_PUBLICATION,
  PUBLICATION_CANARY_GAME_ID,
  PUBLICATION_LIMITS,
  assertPublicationIdentity,
  assertPublicationManifest,
  classifyS3Failure,
  createPublicationBudget,
  nextPublicationBatch,
  parseOfflineJournal,
  publicationBatchPolicy,
  publicationBoundaryPolicy,
  publicationReadPolicy,
  publishVerifiedGame,
  type GetOutcome,
  type OfflineJournalEntry,
  type PublicationStore,
  type PutOutcome,
} from '@/lib/historical/props-offline-publication';

function row(columns: readonly string[], values: Record<string, string | null>): RestorationCell[] {
  return columns.map((column) => values[column] ?? null);
}

const snapshot = row(SNAPSHOT_COLUMNS, {
  id: '6f1e8c2a-9b34-4d5e-8f70-123456789abc',
  game_id: '18447934',
  player_id: '17',
  player_name: 'José "Neto"',
  sportsbook: 'draftkings',
  prop_type: 'points',
  market_type: 'over_under',
  side: 'over',
  line_value: '20.5',
  odds_american: '-110',
  odds_decimal: '1.9090909090909092',
  implied_probability: '0.5238095238095238',
  fetched_at: '2026-10-21 21:58:59.703+00',
});

const closing = row(CLOSING_COLUMNS, {
  game_id: '18447934',
  player_id: '17',
  player_name: 'José "Neto"',
  sportsbook: 'draftkings',
  prop_type: 'points',
  market_type: 'over_under',
  side: 'over',
  line_value: '20.5',
  odds_american: '-110',
  decision_at: '2026-10-21 23:00:00.125+00',
  game_start_time: '2026-10-22 00:00:00+00',
  materialized_at: '2026-10-22 01:00:00+00',
  decision_clock: null,
});

const firstSeen = row(FIRST_SEEN_COLUMNS, {
  game_id: '18447934',
  player_id: '17',
  sportsbook: 'draftkings',
  prop_type: 'points',
  market_type: 'over_under',
  side: 'over',
  line_value: '20.5',
  first_seen_at: '2026-10-21 21:58:59.703+00',
  first_seen_clock: 'pre_tip',
  game_start_time: '2026-10-22 00:00:00+00',
  materialized_at: '2026-10-22 01:00:00+00',
});

function entry(gameId: string, population: OfflineJournalEntry['population'], counts: Pick<OfflineJournalEntry, 'snapshotCount' | 'closingCount' | 'firstSeenCount' | 'logicalBytes' | 'compressedBytes'>): OfflineJournalEntry {
  return {
    gameId,
    status: 'verified',
    checksum: 'a'.repeat(64),
    checksumsMatch: true,
    population,
    ...counts,
  };
}

class FakeStore implements PublicationStore {
  readonly calls: string[] = [];
  readonly objects = new Map<string, Buffer>();
  putStatus = new Map<string, 409 | 412>();
  denyGets = new Set<string>();

  async putCreateOnly(key: string, body: Buffer): Promise<PutOutcome> {
    this.calls.push(`put ${key}`);
    const status = this.putStatus.get(key);
    if (status === 409) return { kind: 'conflict-409', httpStatus: 409 };
    if (status === 412) return { kind: 'precondition-412', httpStatus: 412 };
    this.objects.set(key, Buffer.from(body));
    return { kind: 'created', httpStatus: 200, versionId: `v-${key}`, etag: '"created"' };
  }

  async getObject(key: string, maxBytes: number): Promise<GetOutcome> {
    this.calls.push(`get ${key}`);
    if (this.denyGets.has(key)) throw new PropsArchiveError('not_covered', 'publication read was denied and does not prove the object is absent');
    const body = this.objects.get(key);
    if (!body) throw new PropsArchiveError('missing', 'publication object is absent');
    if (body.length > maxBytes) throw new PropsArchiveError('too_large', 'publication object exceeds the reserved read');
    return { body: Buffer.from(body), httpStatus: 200, versionId: `got-${key}`, etag: '"got"' };
  }
}

describe('offline publication manifest', () => {
  const journal = path.join(homedir(), 'Library/Application Support/court-context-m10f/m10e-journal.jsonl');

  it('keeps 403 distinct from an absent object and separates 409 from 412', () => {
    expect(classifyS3Failure(403, 'AccessDenied')).toBe('denied');
    expect(classifyS3Failure(404, 'NoSuchKey')).toBe('absent');
    expect(classifyS3Failure(409, 'ConditionalRequestConflict')).toBe('conflict-409');
    expect(classifyS3Failure(412, 'PreconditionFailed')).toBe('precondition-412');
    expect(assertPublicationIdentity('arn:aws:sts::260029269390:assumed-role/court-context-props-offline-publication/m10f')).toBeUndefined();
    expect(() => assertPublicationIdentity('arn:aws:iam::260029269390:user/karl-dev')).toThrow(/restricted role/);
  });

  it('selects one game from each population and then at most ten', () => {
    const entries = [
      entry('21717922', 'verified_production_canary', { snapshotCount: 6067, closingCount: 862, firstSeenCount: 862, logicalBytes: 10, compressedBytes: 10 }),
      entry('21717856', 'additional_historical_snapshots', { snapshotCount: 2, closingCount: 1, firstSeenCount: 1, logicalBytes: 10, compressedBytes: 10 }),
      entry('21717857', 'additional_historical_snapshots', { snapshotCount: 2, closingCount: 1, firstSeenCount: 1, logicalBytes: 10, compressedBytes: 10 }),
      entry('21717855', 'retained_postgres_inventory', { snapshotCount: 1, closingCount: 1, firstSeenCount: 1, logicalBytes: 10, compressedBytes: 10 }),
      entry('18447934', 'retained_research', { snapshotCount: 0, closingCount: 1, firstSeenCount: 0, logicalBytes: 10, compressedBytes: 10 }),
      ...Array.from({ length: 12 }, (_, index) => entry(String(18447940 + index), 'retained_research', { snapshotCount: 0, closingCount: 1, firstSeenCount: 0, logicalBytes: 10, compressedBytes: 10 })),
    ];
    expect(nextPublicationBatch(entries, new Set()).map((item) => item.gameId)).toEqual(['21717855', '21717856', '18447934']);
    const completed = new Set(['21717855', '21717856', '18447934']);
    const second = nextPublicationBatch(entries, completed);
    expect(second).toHaveLength(PUBLICATION_LIMITS.maxGamesPerBatch);
    expect(second.some((item) => item.gameId === PUBLICATION_CANARY_GAME_ID)).toBe(false);
  });

  it('allows create-only writes for the batch and denies the canary, current, and raw prefixes', () => {
    const policy = JSON.stringify(publicationBatchPolicy(['18447934', '21717855', '21717856']));
    const boundary = JSON.stringify(publicationBoundaryPolicy());
    const read = JSON.stringify(publicationReadPolicy());
    expect(policy).toContain('"s3:if-none-match":"*"');
    expect(policy).toContain('"s3:if-match":"true"');
    expect(policy).toContain('"s3:if-match":"false"');
    expect(policy).not.toContain('game=21717922');
    expect(boundary).toContain('game=21717922');
    expect(boundary).toContain('/current/*');
    expect(boundary).toContain('/raw/*');
    expect(boundary).toContain('s3:DeleteObject');
    expect(boundary).toContain('s3:CreateMultipartUpload');
    expect(read).toContain('s3:GetObject');
    expect(read).toContain('s3:PutObject');
    const ten = JSON.stringify(publicationBatchPolicy(Array.from({ length: 10 }, (_, index) => String(18447934 + index))));
    expect(ten.length).toBeLessThan(10_240);
    expect(() => publicationBatchPolicy(['21717922'])).toThrow(/21717922/);
  });

  it.skipIf(!existsSync(journal))('accepts the durable offline journal totals', () => {
    const publishable = assertPublicationManifest(parseOfflineJournal(readFileSync(journal, 'utf8')));
    expect(publishable).toHaveLength(EXPECTED_PUBLICATION.games);
    expect(publishable.reduce((sum, item) => sum + item.snapshotCount, 0)).toBe(EXPECTED_PUBLICATION.snapshotCount);
    expect(publishable.some((item) => item.gameId === PUBLICATION_CANARY_GAME_ID)).toBe(false);
  });
});

describe('publishVerifiedGame', () => {
  const artifact = buildRestorationArtifact({ gameId: '18447934', snapshots: [snapshot], closing: [closing], firstSeen: [firstSeen] });
  const encoded = encodeRestoration(artifact);
  const source = entry('18447934', 'retained_research', {
    snapshotCount: 1,
    closingCount: 1,
    firstSeenCount: 1,
    logicalBytes: encoded.logicalBytes,
    compressedBytes: encoded.body.length,
  });
  source.checksum = restorationChecksum(artifact);

  it('publishes provenance before the pointer and keeps a null decision clock', async () => {
    const store = new FakeStore();
    const record = await publishVerifiedGame({
      entry: source,
      body: encoded.body,
      store,
      budget: createPublicationBudget(),
      allowlist: new Set(['18447934']),
    });
    const provenanceCall = store.calls.findIndex((call) => call.startsWith('put') && call.includes('provenance.json'));
    const pointerCall = store.calls.findIndex((call) => call.startsWith('put') && call.includes('published.json'));
    expect(provenanceCall).toBeGreaterThan(-1);
    expect(pointerCall).toBeGreaterThan(provenanceCall);
    const provenance = JSON.parse(store.objects.get(record.provenanceKey)!.toString('utf8')) as { productionReconciliation: string; sourceCoverage: string; objectSha256: string };
    expect(provenance.productionReconciliation).toBe('not performed');
    expect(provenance.sourceCoverage).toBe('unavailable');
    expect(provenance.objectSha256).toBe(record.objectSha256);
    expect(record.objectPut).toBe('created');
    expect(store.calls.filter((call) => call.startsWith('get') && call.includes('/objects/'))).toHaveLength(2);
  });

  it('treats matching 412 and 409 responses as idempotent and stops on a different body', async () => {
    const store = new FakeStore();
    await publishVerifiedGame({ entry: source, body: encoded.body, store, budget: createPublicationBudget(), allowlist: new Set(['18447934']) });
    store.putStatus.set(store.objects.keys().next().value ?? '', 412);
    const objectKey = [...store.objects.keys()].find((key) => key.includes('/objects/'))!;
    const provenanceKey = [...store.objects.keys()].find((key) => key.endsWith('provenance.json'))!;
    store.putStatus.set(objectKey, 412);
    store.putStatus.set(provenanceKey, 409);
    store.calls.length = 0;
    const again = await publishVerifiedGame({ entry: source, body: encoded.body, store, budget: createPublicationBudget(), allowlist: new Set(['18447934']) });
    expect(again.objectPut).toBe('precondition-412');
    expect(again.provenancePut).toBe('conflict-409');
    store.objects.set(objectKey, Buffer.alloc(encoded.body.length, 7));
    await expect(publishVerifiedGame({ entry: source, body: encoded.body, store, budget: createPublicationBudget(), allowlist: new Set(['18447934']) })).rejects.toThrow(/not overwritten/);
    expect(store.calls.filter((call) => call.includes('published.json') && call.startsWith('put'))).toHaveLength(1);
  });

  it('does not treat a denied read as an absent object and stops before the upload budget is exceeded', async () => {
    const denied = new FakeStore();
    const objectKey = `historical-props/schema=props-source-restoration.v1/game=18447934/objects/${'b'.repeat(64)}.json.gz`;
    denied.denyGets.add(objectKey);
    denied.putCreateOnly = async (key) => {
      denied.calls.push(`put ${key}`);
      denied.denyGets.add(key);
      return { kind: 'created', httpStatus: 200, versionId: 'v', etag: '"created"' };
    };
    await expect(publishVerifiedGame({ entry: source, body: encoded.body, store: denied, budget: createPublicationBudget(), allowlist: new Set(['18447934']) })).rejects.toThrow(/does not prove the object is absent/);
    expect(denied.calls.some((call) => call.includes('published.json'))).toBe(false);

    const blocked = new FakeStore();
    const budget = createPublicationBudget({ ...PUBLICATION_LIMITS, maxUploadBytes: encoded.body.length - 1 });
    await expect(publishVerifiedGame({ entry: source, body: encoded.body, store: blocked, budget, allowlist: new Set(['18447934']) })).rejects.toThrow(/upload budget/);
    expect(blocked.calls).toHaveLength(0);
    await expect(publishVerifiedGame({
      entry: { ...source, gameId: '21717922' },
      body: encoded.body,
      store: blocked,
      budget: createPublicationBudget(),
      allowlist: new Set(['21717922']),
    })).rejects.toThrow(/21717922/);
  });
});
