import { describe, expect, it } from 'vitest';
import { retentionRunnerMode } from '../index';

describe('acquisition retention runner', () => {
  it('stays disabled unless production plan is set without execute authorization', () => {
    expect(retentionRunnerMode({})).toBe('disabled');
    expect(retentionRunnerMode({
      ACQUISITION_RETENTION: 'execute',
      ACQUISITION_RETENTION_EXECUTE: 'authorized',
      ACQUISITION_RETENTION_TARGET: 'production',
    })).toBe('disabled');
    expect(retentionRunnerMode({
      ACQUISITION_RETENTION: 'plan',
      ACQUISITION_RETENTION_TARGET: 'production',
      ACQUISITION_RETENTION_EXECUTE: 'authorized',
    })).toBe('disabled');
    expect(retentionRunnerMode({
      ACQUISITION_RETENTION: 'plan',
      ACQUISITION_RETENTION_TARGET: 'production',
    })).toBe('plan');
  });
});
