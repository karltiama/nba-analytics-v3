import { describe, expect, it } from 'vitest';
import { acquisitionRetentionMode, runAcquisitionRetentionEntry } from '@/lib/acquisition/retention-entry';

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

  it('returns without deleting when the entry is disabled', async () => {
    await expect(runAcquisitionRetentionEntry({ env: {} })).resolves.toEqual({
      status: 'disabled',
      deleted: 0,
      blocked: 0,
      batches: 0,
    });
  });
});
