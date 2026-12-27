import { describe, expect, it, vi } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import { createInjuryArchiveStore, resolveInjuryRetentionMode } from '../index';

const open = {
  INJURY_RETENTION_MODE: 'execute',
  PRUNE_ENABLED: '1',
  DATA_MODE: 'live_api',
  OFFSEASON_MODE: '0',
  CRON_DRY_RUN: '0',
};

describe('injury retention Lambda', () => {
  it('reads only unless a mode is set', () => {
    expect(resolveInjuryRetentionMode({}).mode).toBe('plan');
    expect(resolveInjuryRetentionMode({ ...open, INJURY_RETENTION_MODE: 'yes' }).mode).toBe('plan');
    expect(resolveInjuryRetentionMode({ ...open, INJURY_RETENTION_MODE: 'archive' }).mode).toBe('archive');
  });

  it('deletes only when every prune flag is open, and otherwise still backs up', () => {
    expect(resolveInjuryRetentionMode(open)).toEqual({ mode: 'execute', reason: null });
    for (const key of ['PRUNE_ENABLED', 'DATA_MODE', 'OFFSEASON_MODE', 'CRON_DRY_RUN'] as const) {
      const result = resolveInjuryRetentionMode({ ...open, [key]: undefined });
      expect(result.mode, key).toBe('archive');
      expect(result.reason, key).toContain(key);
    }
  });

  it('reads the odds mode from its own variable, behind the same prune flags', () => {
    expect(resolveInjuryRetentionMode({ ...open, ODDS_RETENTION_MODE: 'execute' }, 'ODDS_RETENTION_MODE').mode).toBe('execute');
    expect(resolveInjuryRetentionMode({ ...open, PRUNE_ENABLED: '0', ODDS_RETENTION_MODE: 'execute' }, 'ODDS_RETENTION_MODE').mode).toBe('archive');
    expect(resolveInjuryRetentionMode({ ...open }, 'ODDS_RETENTION_MODE').mode).toBe('plan');
  });

  it('treats only a missing object as missing, and writes days create-only', async () => {
    const send = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NoSuchKey' }))
      .mockRejectedValueOnce(Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }))
      .mockResolvedValue({});
    const store = createInjuryArchiveStore({ send } as unknown as Pick<S3Client, 'send'>, 'bucket');
    await expect(store.getText('a')).resolves.toBeNull();
    await expect(store.getText('a')).rejects.toThrow('AccessDenied');
    await store.createText('day', 'body');
    expect(send.mock.calls[2][0].input).toMatchObject({ Bucket: 'bucket', Key: 'day', IfNoneMatch: '*' });
  });
});
