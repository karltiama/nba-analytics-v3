import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateDestructivePruneGate } from '@/lib/prune/env-gate';
import {
  PROTECTED_PRUNE_RELATIONS,
  PROPS_DRY_RUN_SELECT_SQL,
  assertDryRunTarget,
  buildPropsDryRunReport,
  type PropsSnapshotCandidate,
} from '@/lib/prune/props-dry-run';

const NOW = new Date('2026-11-30T18:00:00.000Z');
const OLD = '2026-11-01T18:00:00.000Z';
const RECENT = '2026-11-29T18:00:00.000Z';

function candidate(overrides: Partial<PropsSnapshotCandidate> = {}): PropsSnapshotCandidate {
  return {
    id: 'row-1',
    gameId: 10,
    fetchedAt: OLD,
    marketType: 'over_under',
    side: 'over',
    gameStatus: 'Final',
    gameStartTime: '2026-11-02T00:00:00.000Z',
    closingLinePresent: true,
    firstSeenPresent: true,
    archiveKey: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/game.json.gz',
    archiveStatus: 'archived',
    rowsArchived: 4,
    pullRowCount: 4,
    checksumMatches: true,
    archiveComplete: true,
    currentBoardReferenced: false,
    ...overrides,
  };
}

function report(rows: PropsSnapshotCandidate[], rawRequiredByProduct = false, batchLimit?: number) {
  return buildPropsDryRunReport(rows, {
    now: NOW,
    rawRequiredByProduct,
    batchLimit,
    averageRowBytes: 100,
  });
}

describe('props snapshot dry-run', () => {
  it('keeps a recent snapshot inside the retention window', () => {
    const result = report([candidate({ fetchedAt: RECENT })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_RETENTION_WINDOW' });
  });

  it('accepts an expired snapshot only when every required check passes', () => {
    const result = report([candidate()]);
    expect(result.decisions[0]).toMatchObject({ status: 'ELIGIBLE_VERIFIED' });
    expect(result.estimatedEligibleBytes).toBe(100);
  });

  it('blocks a missing closing line', () => {
    const result = report([candidate({ closingLinePresent: false })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_MISSING_CLOSING_LINE' });
  });

  it('blocks a missing archive', () => {
    const result = report([candidate({ archiveKey: null, archiveStatus: 'pending' })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_MISSING_ARCHIVE' });
  });

  it('blocks a checksum that was not verified', () => {
    const result = report([candidate({ checksumMatches: false })]);
    expect(result.decisions[0]).toMatchObject({
      status: 'BLOCKED_ARCHIVE_INTEGRITY',
      reason: 'checksum_not_verified',
    });
  });

  it('blocks an incomplete archive', () => {
    const result = report([candidate({ archiveComplete: false, rowsArchived: 1, pullRowCount: 4 })]);
    expect(result.decisions[0]).toMatchObject({
      status: 'BLOCKED_ARCHIVE_INTEGRITY',
      reason: 'archive_incomplete',
    });
  });

  it('blocks a current-board reference', () => {
    const result = report([candidate({ currentBoardReferenced: true })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_CURRENT_REFERENCE' });
  });

  it('refuses the protected relations and does not name them in the select', () => {
    for (const relation of PROTECTED_PRUNE_RELATIONS) {
      expect(() => assertDryRunTarget(relation)).toThrow(/protected relation/);
      expect(PROPS_DRY_RUN_SELECT_SQL).not.toContain(`FROM ${relation}`);
    }
  });

  it('fails closed when the market is outside the known contract', () => {
    const result = report([candidate({ marketType: 'yes_no', side: 'yes' })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_UNKNOWN_CONTRACT' });
  });

  it('has no delete statement and no production S3 write', () => {
    const source = readFileSync(path.join(__dirname, '../props-dry-run.ts'), 'utf8');
    expect(source).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(source).not.toMatch(/PutObject|DeleteObject|upload\(/);
    expect(PROPS_DRY_RUN_SELECT_SQL).not.toMatch(/\bDELETE\b/i);
    const result = report([candidate()]);
    expect(result.deleted).toBe(0);
    expect(result.s3Writes).toBe(0);
  });

  it('orders candidates by game, time, and id', () => {
    const result = report([
      candidate({ id: 'b', gameId: 2, fetchedAt: OLD }),
      candidate({ id: 'a', gameId: 1, fetchedAt: '2026-11-03T00:00:00.000Z' }),
      candidate({ id: 'c', gameId: 1, fetchedAt: OLD }),
    ]);
    expect(result.decisions.map((decision) => decision.id)).toEqual(['c', 'a', 'b']);
  });

  it('respects the batch limit', () => {
    const rows = [1, 2, 3].map((gameId) => candidate({ id: `g-${gameId}`, gameId }));
    const result = report(rows, false, 2);
    expect(result.examined).toBe(2);
    expect(result.decisions.map((decision) => decision.id)).toEqual(['g-1', 'g-2']);
  });

  it('keeps going when one candidate fails verification', () => {
    const result = report([
      candidate({ id: 'bad', checksumMatches: false }),
      candidate({ id: 'good' }),
    ]);
    expect(result.counts.BLOCKED_ARCHIVE_INTEGRITY).toBe(1);
    expect(result.counts.ELIGIBLE_VERIFIED).toBe(1);
  });

  it('repeats the same report for the same input', () => {
    const rows = [candidate({ id: 'z', gameId: 3 }), candidate({ id: 'a', gameId: 1 })];
    expect(report(rows)).toEqual(report([...rows].reverse()));
  });

  it('leaves destructive pruning disabled when the production flags are absent', () => {
    const gate = evaluateDestructivePruneGate({});
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/PRUNE_ENABLED/);
  });

  it('blocks raw rows while Props Explorer still reads them', () => {
    const result = report([candidate()], true);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_RESEARCH_DEPENDENCY' });
    expect(result.counts.ELIGIBLE_VERIFIED).toBe(0);
  });

  it('blocks a game that is not final', () => {
    const result = report([candidate({ gameStatus: 'scheduled' })]);
    expect(result.decisions[0]).toMatchObject({ status: 'BLOCKED_GAME_STATE' });
  });
});
