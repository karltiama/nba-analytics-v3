import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { archiveEnvelope, InMemoryAcqArchiveStore } from '@/lib/acquisition/archive';
import { captureFetch, sha256Hex } from '@/lib/acquisition/capture';
import { buildEnvelope, envelopeSha256 } from '@/lib/acquisition/envelope';
import {
  ACQUISITION_DISPLAY_REFERENCES,
  ACQUISITION_DRY_RUN_SELECT_SQL,
  ACQUISITION_RETENTION_SCAN_SQL,
  DESTRUCTIVE_ACQUISITION_RETENTION_ENABLED,
  authorizeAcquisitionDeletion,
  buildAcquisitionDryRunReport,
  verifyAcquisitionContent,
  type AcquisitionRetentionCandidate,
} from '@/lib/acquisition/retention-dry-run';
import type { ColdReplayEvidence } from '@/lib/acquisition/cold-verify';

const NOW = new Date('2026-11-30T18:00:00.000Z');
const OLD = '2026-10-01T18:00:00.000Z';
const RECENT = '2026-11-20T18:00:00.000Z';
const HASH = 'ab'.repeat(32);

function evidence(overrides: Partial<ColdReplayEvidence> = {}): ColdReplayEvidence {
  return {
    ok: true,
    requestId: 'req-1',
    metadataKey: 'ops-ledger/version=acq-ledger-cold.v1/request_id=req-1.json.gz',
    metadataSha256: HASH,
    providerKey:
      'raw/source=balldontlie/league=nba/season=2026/entity=acq_games/obs_date=2026-10-01/scope=date/scope_id=2026-10-01/obs=20261001T180000000Z__run=run1__req=req-1__p=0000.json.gz',
    envelopeSha256: HASH,
    bodySha256: HASH,
    metadataMatches: true,
    verifiedAt: NOW.toISOString(),
    reason: 'cold_replay_verified',
    ...overrides,
  };
}

function candidate(overrides: Partial<AcquisitionRetentionCandidate> = {}): AcquisitionRetentionCandidate {
  return {
    requestId: 'req-1',
    requestStartedAt: OLD,
    archiveStatus: 'archived',
    s3Key: 'raw/source=balldontlie/league=nba/season=2026/entity=acq_games/obs_date=2026-10-01/scope=date/scope_id=2026-10-01/obs=20261001T180000000Z__run=run1__req=req-1__p=0000.json.gz',
    envelopeSha256: HASH,
    bodySha256: HASH,
    archivedAt: '2026-10-01T18:00:01.000Z',
    httpStatus: 200,
    parseOk: true,
    pinnedByForeignKey: false,
    referencedByParent: false,
    applicationReferencesClear: true,
    coldEvidence: evidence(),
    reconciliationPending: false,
    objectExists: true,
    archiveRequestId: 'req-1',
    contentVerified: true,
    envelopeChecksumMatches: true,
    bodyChecksumMatches: true,
    ...overrides,
  };
}

function report(rows: AcquisitionRetentionCandidate[], batchLimit?: number) {
  return buildAcquisitionDryRunReport(rows, { now: NOW, batchLimit, averageRowBytes: 200 });
}

function refusal(overrides: Partial<Parameters<typeof authorizeAcquisitionDeletion>[0]> = {}) {
  return authorizeAcquisitionDeletion({
    now: NOW,
    expiresAt: '2026-11-30T19:00:00.000Z',
    digestMatches: true,
    rowsStillMatch: true,
    referencesStillClear: true,
    foreignKeyViolation: false,
    batchSize: 1,
    ...overrides,
  });
}

describe('acquisition retention dry-run', () => {
  it('keeps a row inside the 14 day window', () => {
    const result = report([candidate({ requestStartedAt: RECENT })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_RETENTION_WINDOW' });
    expect(result.retentionDays).toBe(14);
  });

  it('accepts an old archived row only when every check passes', () => {
    const result = report([candidate()]);
    expect(result.decisions[0]).toMatchObject({ status: 'ELIGIBLE_VERIFIED' });
    expect(result.estimatedEligibleBytes).toBe(200);
    expect(result.deleted).toBe(0);
  });

  it('keeps a display foreign key pinned', () => {
    const result = report([candidate({ pinnedByForeignKey: true })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_FOREIGN_KEY_REFERENCE' });
  });

  it('blocks an unresolved application reference and a parent pointer', () => {
    expect(report([candidate({ applicationReferencesClear: null })]).decisions[0]?.status).toBe(
      'BLOCKED_APPLICATION_REFERENCE'
    );
    expect(report([candidate({ referencedByParent: true })]).decisions[0]).toMatchObject({
      status: 'BLOCKED_APPLICATION_REFERENCE',
      reason: 'parent_request_id',
    });
  });

  it('blocks a recorded key whose object was not found', () => {
    const result = report([candidate({ objectExists: false })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_MISSING_ARCHIVE' });
  });

  it('blocks a checksum that was not recomputed from the object', () => {
    const result = report([candidate({ contentVerified: false, envelopeChecksumMatches: false })]);
    expect(result.decisions[0]).toMatchObject({
      status: 'BLOCKED_ARCHIVE_INTEGRITY',
      reason: 'content_checksum_not_verified',
    });
  });

  it('blocks an archive whose request id does not match the row', () => {
    const result = report([candidate({ archiveRequestId: 'req-other' })]);
    expect(result.decisions[0]).toMatchObject({
      status: 'BLOCKED_ARCHIVE_INTEGRITY',
      reason: 'archive_identity_mismatch',
    });
  });

  it('blocks incomplete metadata', () => {
    expect(report([candidate({ parseOk: null })]).decisions[0]?.status).toBe('BLOCKED_INCOMPLETE_METADATA');
    expect(report([candidate({ envelopeSha256: null })]).decisions[0]?.status).toBe('BLOCKED_INCOMPLETE_METADATA');
  });

  it('keeps pending and failed rows', () => {
    expect(report([candidate({ archiveStatus: 'pending' })]).decisions[0]).toMatchObject({
      status: 'BLOCKED_ARCHIVE_STATUS',
      reason: 'pending',
    });
    expect(report([candidate({ archiveStatus: 'archive_failed' })]).decisions[0]).toMatchObject({
      status: 'BLOCKED_ARCHIVE_STATUS',
      reason: 'archive_failed',
    });
  });

  it('blocks expiration until cold replay evidence is fresh and matching', () => {
    expect(report([candidate({ coldEvidence: null })]).decisions[0]).toMatchObject({
      status: 'BLOCKED_REPLAY_DEPENDENCY',
      reason: 'cold_evidence_absent',
    });
    const stale = new Date(NOW.getTime() - 16 * 60 * 1000).toISOString();
    expect(report([candidate({ coldEvidence: evidence({ verifiedAt: stale }) })]).decisions[0]).toMatchObject({
      status: 'BLOCKED_REPLAY_DEPENDENCY',
      reason: 'cold_evidence_expired',
    });
    expect(report([candidate({ coldEvidence: evidence({ requestId: 'req-other' }) })]).decisions[0]).toMatchObject({
      reason: 'cold_evidence_mismatch',
    });
    const source = readFileSync(path.join(__dirname, '../retention-dry-run.ts'), 'utf8');
    expect(source).not.toContain('replayPreserved');
  });

  it('has no delete statement and no production S3 write', () => {
    const source = readFileSync(path.join(__dirname, '../retention-dry-run.ts'), 'utf8');
    expect(source).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(source).not.toMatch(/PutObject|DeleteObject|putIfAbsent/);
    expect(ACQUISITION_DRY_RUN_SELECT_SQL).not.toMatch(/\bDELETE\b/i);
    expect(ACQUISITION_RETENTION_SCAN_SQL).toContain('SS.US"Z"\')');
    expect(ACQUISITION_RETENTION_SCAN_SQL).toContain('request_id)\n         >');
    expect(ACQUISITION_RETENTION_SCAN_SQL).not.toMatch(/\bDELETE\b/i);
    for (const [table, column] of ACQUISITION_DISPLAY_REFERENCES) {
      expect(ACQUISITION_DRY_RUN_SELECT_SQL).toContain(table);
      expect(ACQUISITION_DRY_RUN_SELECT_SQL).toContain(column);
    }
    expect(report([candidate()]).s3Writes).toBe(0);
  });

  it('orders by request start and request id', () => {
    const result = report([
      candidate({ requestId: 'b', requestStartedAt: '2026-10-02T00:00:00.000Z' }),
      candidate({ requestId: 'c', requestStartedAt: OLD }),
      candidate({ requestId: 'a', requestStartedAt: OLD }),
    ]);
    expect(result.examinedIds).toEqual(['a', 'c', 'b']);
  });

  it('rejects a batch above the cap and keeps the default cap', () => {
    const rows = ['a', 'b', 'c'].map((requestId) => candidate({ requestId }));
    expect(report(rows, 2).examinedIds).toEqual(['a', 'b']);
    expect(() => report(rows, 26)).toThrow(/batch_limit_invalid/);
  });

  it('refuses an expired manifest', () => {
    expect(refusal({ expiresAt: '2026-11-30T17:00:00.000Z' })).toMatchObject({
      authorized: false,
      deleted: 0,
      reason: 'manifest_expired',
    });
  });

  it('refuses a candidate that changed after selection', () => {
    expect(refusal({ rowsStillMatch: false }).reason).toBe('candidate_changed');
  });

  it('refuses a reference that appears after selection', () => {
    expect(refusal({ referencesStillClear: false }).reason).toBe('reference_created_after_selection');
  });

  it('refuses when a foreign key would reject the delete', () => {
    expect(refusal({ foreignKeyViolation: true }).reason).toBe('foreign_key_violation');
  });

  it('repeats the same refusal and the same report', () => {
    const rows = [candidate({ requestId: 'z' }), candidate({ requestId: 'a' })];
    expect(report(rows)).toEqual(report([...rows].reverse()));
    expect(refusal()).toEqual(refusal());
    expect(refusal().deleted).toBe(0);
  });

  it('stays disabled when a generic flag is set', () => {
    expect(DESTRUCTIVE_ACQUISITION_RETENTION_ENABLED).toBe(false);
    expect(refusal().reason).toBe('destructive_execution_not_enabled');
    expect(refusal({ envFlag: '1' })).toMatchObject({
      authorized: false,
      reason: 'generic_flag_is_not_authorization',
    });
    const migration = readFileSync(
      path.join(__dirname, '../../../db/schemas/MIGRATION_acquisition_requests.sql'),
      'utf8'
    );
    expect(migration).toMatch(/append-only \(delete of/);
  });

  it('verifies content from the gzip object and does not write it', async () => {
    const store = new InMemoryAcqArchiveStore();
    const cap = await captureFetch({
      url: 'https://api.example.test/v1/games?dates[]=2026-10-01',
      fetchImpl: async () => new Response('{"data":[]}', { status: 200 }),
      now: () => new Date('2026-10-01T18:00:00.000Z'),
    });
    const env = buildEnvelope({
      collector: { name: 'unit-test', version: 'test-sha' },
      provider: 'balldontlie',
      league: 'nba',
      endpoint_family: 'games',
      capture: cap,
      page_index: 0,
      identity: { request_id: 'req-content', pull_run_id: 'run1', attempt: 1 },
      scope: { kind: 'date', scope_id: '2026-10-01', season: 2026 },
    });
    const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date('2026-10-01T18:00:01.000Z') });
    expect(archived.status).toBe('ARCHIVED');
    if (archived.status !== 'ARCHIVED') return;
    const writes = store.putCalls;
    const verified = await verifyAcquisitionContent(store, {
      requestId: 'req-content',
      s3Key: archived.key,
      envelopeSha256: envelopeSha256(env),
      bodySha256: env.response!.body_sha256,
    });
    expect(verified.contentVerified).toBe(true);
    expect(store.putCalls).toBe(writes);
    const wrong = await verifyAcquisitionContent(store, {
      requestId: 'req-other',
      s3Key: archived.key,
      envelopeSha256: sha256Hex(Buffer.from('nope')),
      bodySha256: env.response!.body_sha256,
    });
    expect(wrong.identityMatches).toBe(false);
    expect(wrong.contentVerified).toBe(false);
    expect(wrong.reason).toBe('archive_identity_mismatch');
    expect(store.putCalls).toBe(writes);
  });

  it('verifies scoreboard and live box-score envelopes with the same checksum rules', async () => {
    for (const family of ['scoreboard_games', 'box_scores_live'] as const) {
      const store = new InMemoryAcqArchiveStore();
      const cap = await captureFetch({
        url: `https://api.example.test/v1/${family}`,
        fetchImpl: async () => new Response('{"data":[{"id":1}]}', { status: 200 }),
        now: () => new Date('2026-10-01T18:00:00.000Z'),
      });
      const env = buildEnvelope({
        collector: { name: 'unit-test', version: 'test-sha' },
        provider: 'balldontlie',
        league: 'nba',
        endpoint_family: family,
        capture: cap,
        page_index: 0,
        identity: { request_id: `req-${family}`, pull_run_id: 'run1', attempt: 1 },
        scope: { kind: 'date', scope_id: '2026-10-01', season: 2026 },
      });
      const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date('2026-10-01T18:00:01.000Z') });
      expect(archived.status).toBe('ARCHIVED');
      if (archived.status !== 'ARCHIVED') return;
      expect(archived.key).toContain(`entity=acq_${family}/`);
      const verified = await verifyAcquisitionContent(store, {
        requestId: `req-${family}`,
        s3Key: archived.key,
        envelopeSha256: envelopeSha256(env),
        bodySha256: env.response!.body_sha256,
      });
      expect(verified).toMatchObject({
        contentVerified: true,
        envelopeChecksumMatches: true,
        bodyChecksumMatches: true,
        reason: 'content_checksum_verified',
      });
    }
  });

  it('rejects an envelope whose declared body hash does not match the body', async () => {
    const store = new InMemoryAcqArchiveStore();
    const cap = await captureFetch({
      url: 'https://api.example.test/v1/scoreboard',
      fetchImpl: async () => new Response('{"data":[]}', { status: 200 }),
      now: () => new Date('2026-10-01T18:00:00.000Z'),
    });
    const env = buildEnvelope({
      collector: { name: 'unit-test', version: 'test-sha' },
      provider: 'balldontlie',
      league: 'nba',
      endpoint_family: 'scoreboard_games',
      capture: cap,
      page_index: 0,
      identity: { request_id: 'req-corrupt', pull_run_id: 'run1', attempt: 1 },
      scope: { kind: 'date', scope_id: '2026-10-01', season: 2026 },
    });
    const archived = await archiveEnvelope({ store, envelope: env, now: () => new Date('2026-10-01T18:00:01.000Z') });
    expect(archived.status).toBe('ARCHIVED');
    if (archived.status !== 'ARCHIVED') return;
    const stored = store.objects.get(archived.key);
    expect(stored).toBeTruthy();
    const parsed = JSON.parse(gunzipSync(stored!.body).toString('utf8')) as { response: { body_sha256: string } };
    parsed.response.body_sha256 = 'aa'.repeat(32);
    stored!.body = gzipSync(Buffer.from(JSON.stringify(parsed)));
    const verified = await verifyAcquisitionContent(store, {
      requestId: 'req-corrupt',
      s3Key: archived.key,
      envelopeSha256: envelopeSha256(env),
      bodySha256: env.response!.body_sha256,
    });
    expect(verified).toMatchObject({
      contentVerified: false,
      reason: 'content_checksum_not_verified',
    });
  });

  it('keeps an unreadable object blocked without calling it a checksum mismatch', async () => {
    const store = {
      async putIfAbsent() {
        throw new Error('unused');
      },
      async head() {
        return null;
      },
      async get() {
        throw new Error('AccessDenied');
      },
    };
    const verified = await verifyAcquisitionContent(store, {
      requestId: 'req-denied',
      s3Key: 'raw/source=balldontlie/league=nba/season=2026/entity=acq_scoreboard_games/dt=2026-10-01/request_id=req-denied.json.gz',
      envelopeSha256: HASH,
      bodySha256: HASH,
    });
    expect(verified).toMatchObject({
      objectExists: true,
      contentVerified: false,
      reason: 'archive_read_failed',
    });
  });
});
