import { describe, expect, it } from 'vitest';
import { acquisitionRetentionMaxBatches, acquisitionRetentionMode, acquisitionRetentionScheduled, planAcquisitionRetentionScan, runAcquisitionRetentionEntry } from '@/lib/acquisition/retention-entry';

function scanRow(id: string, index: number, archiveStatus: string, parseOk: boolean) {
  const cursor = `1971-01-01T00:00:${String(index).padStart(2, '0')}.000000Z`;
  return {
    request_id: id,
    cursor_started_at: cursor,
    request_started_at: new Date('1971-01-01T00:00:00.000Z'),
    archive_status: archiveStatus,
    parse_ok: parseOk,
    pinned_by_foreign_key: false,
    referenced_by_parent: false,
  };
}

function pageReader(rows: Record<string, unknown>[]) {
  return {
    async query(_sql: string, params?: readonly unknown[]) {
      const cursor = params?.[0];
      const start = cursor == null ? 0 : rows.findIndex((row) => row.cursor_started_at === cursor) + 1;
      return { rows: rows.slice(start, start + 25), rowCount: Math.min(25, Math.max(rows.length - start, 0)) };
    },
  };
}

describe('acquisition retention entry', () => {
  it('stays disabled unless plan or an authorized execute is set', () => {
    expect(acquisitionRetentionMode({})).toBe('disabled');
    expect(acquisitionRetentionMode({ ACQUISITION_RETENTION: 'execute' })).toBe('disabled');
    expect(acquisitionRetentionMode({ ACQUISITION_RETENTION: 'plan' })).toBe('plan');
    expect(
      acquisitionRetentionMode({
        ACQUISITION_RETENTION: 'execute',
        ACQUISITION_RETENTION_EXECUTE: 'authorized',
      })
    ).toBe('execute');
  });

  it('caps a production execution at one batch and an isolated execution at four', () => {
    expect(acquisitionRetentionScheduled({})).toBe(false);
    expect(acquisitionRetentionMaxBatches('production', 4, {})).toBe(1);
    expect(acquisitionRetentionMaxBatches('production', 4, { ACQUISITION_RETENTION_SCHEDULED: 'yes' })).toBe(1);
    expect(acquisitionRetentionMaxBatches('production', 4, { ACQUISITION_RETENTION_SCHEDULED: 'authorized' })).toBe(4);
    expect(acquisitionRetentionMaxBatches('production', 8, { ACQUISITION_RETENTION_SCHEDULED: 'authorized' })).toBe(4);
    expect(acquisitionRetentionMaxBatches('isolated', 4, {})).toBe(4);
    expect(acquisitionRetentionMaxBatches('isolated', 8, {})).toBe(4);
  });

  it('reaches a database-eligible row behind one blocked page and stops at the scan budget', async () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    const rows = [
      ...Array.from({ length: 25 }, (_, index) => scanRow(`blocked-${index}`, index, 'pending', false)),
      scanRow('eligible-1', 25, 'archived', true),
    ];
    const planned = await planAcquisitionRetentionScan(pageReader(rows), now);
    expect(planned.reachedDatabaseEligible).toBe(true);
    expect(planned.databaseEligible).toBe(1);
    expect(planned.blocked).toBe(25);
    expect(planned.queries).toBe(2);

    const blocked = Array.from({ length: 201 }, (_, index) => scanRow(`old-${index}`, index, 'pending', false));
    const budget = await planAcquisitionRetentionScan(pageReader(blocked), now);
    expect(budget.reachedDatabaseEligible).toBe(false);
    expect(budget.considered).toBe(200);
    expect(budget.stopReason).toBe('row_budget');
    expect(budget.queries).toBe(8);
  });

  it('reaches eligible rows behind more than 200 blocked rows on the next execution', async () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    const population = [
      ...Array.from({ length: 201 }, (_, index) => scanRow(`blocked-${index}`, index, 'pending', false)),
      scanRow('eligible-a', 201, 'archived', true),
      scanRow('eligible-b', 202, 'archived', true),
    ];
    const first = await planAcquisitionRetentionScan(pageReader(population), now);
    expect(first.databaseEligible).toBe(0);
    expect(first.considered).toBe(200);
    expect(first.wrapped).toBe(false);
    expect(first.cursor?.requestId).toBe('blocked-199');

    const interrupted = await planAcquisitionRetentionScan(pageReader(population), now, { cursor: first.cursor });
    expect(interrupted.eligibleIds).toEqual(['eligible-a', 'eligible-b']);
    expect(interrupted.blocked).toBe(1);
    expect(interrupted.eligibleIds).not.toContain('blocked-200');

    const second = await planAcquisitionRetentionScan(pageReader(population), now, { cursor: first.cursor });
    expect(second.eligibleIds).toEqual(['eligible-a', 'eligible-b']);
    expect(second.wrapped).toBe(true);
    expect(second.cursor).toBeNull();

    const reconsidered = await planAcquisitionRetentionScan(pageReader(population), now, { cursor: second.cursor });
    expect(reconsidered.databaseEligible).toBe(0);
    expect(reconsidered.blocked).toBe(200);
    expect(reconsidered.eligibleIds).not.toContain('eligible-a');
  });

  it('returns without deleting when the entry is disabled', async () => {
    await expect(runAcquisitionRetentionEntry({ env: {} })).resolves.toEqual({
      status: 'disabled',
      deleted: 0,
      blocked: 0,
      batches: 0,
    });
  });
});
