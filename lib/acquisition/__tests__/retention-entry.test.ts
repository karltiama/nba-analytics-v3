import { describe, expect, it } from 'vitest';
import { acquisitionRetentionMaxBatches, acquisitionRetentionMode, runAcquisitionRetentionEntry } from '@/lib/acquisition/retention-entry';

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
    expect(acquisitionRetentionMaxBatches('production', 4)).toBe(1);
    expect(acquisitionRetentionMaxBatches('production')).toBe(1);
    expect(acquisitionRetentionMaxBatches('isolated', 4)).toBe(4);
    expect(acquisitionRetentionMaxBatches('isolated', 8)).toBe(4);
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
