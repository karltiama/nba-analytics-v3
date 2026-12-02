import { describe, expect, it } from 'vitest';
import { countingArchiveStore, handler, retentionRunnerMode } from '../index';

describe('acquisition retention runner', () => {
  it('stays disabled unless production plan is set without execute authorization', () => {
    expect(retentionRunnerMode({})).toBe('disabled');
    expect(retentionRunnerMode({
      ACQUISITION_RETENTION: 'execute',
      ACQUISITION_RETENTION_EXECUTE: 'authorized',
      ACQUISITION_RETENTION_TARGET: 'production',
    })).toBe('execute');
    expect(retentionRunnerMode({
      ACQUISITION_RETENTION: 'plan',
      ACQUISITION_RETENTION_TARGET: 'production',
      ACQUISITION_RETENTION_EXECUTE: 'authorized',
    })).toBe('disabled');
    expect(retentionRunnerMode({
      ACQUISITION_RETENTION: 'execute',
      ACQUISITION_RETENTION_TARGET: 'production',
    })).toBe('disabled');
    expect(retentionRunnerMode({
      ACQUISITION_RETENTION: 'plan',
      ACQUISITION_RETENTION_TARGET: 'production',
    })).toBe('plan');
  });

  it('reads the function environment and ignores the invocation event', async () => {
    const previous = process.env.ACQUISITION_RETENTION;
    const previousTarget = process.env.ACQUISITION_RETENTION_TARGET;
    const previousExecute = process.env.ACQUISITION_RETENTION_EXECUTE;
    const previousUrl = process.env.ACQUISITION_RETENTION_DATABASE_URL;
    delete process.env.ACQUISITION_RETENTION_EXECUTE;
    delete process.env.ACQUISITION_RETENTION_DATABASE_URL;
    process.env.ACQUISITION_RETENTION = 'plan';
    process.env.ACQUISITION_RETENTION_TARGET = 'production';
    try {
      const ignoredEvent = await handler({
        ACQUISITION_RETENTION: 'execute',
        ACQUISITION_RETENTION_EXECUTE: 'authorized',
        ACQUISITION_RETENTION_TARGET: 'production',
        ACQUISITION_RETENTION_SCHEDULED: 'authorized',
        action: 'verify-archives',
        requestIds: ['not-used-without-plan-and-url'],
      });
      expect(ignoredEvent).toEqual({ status: 'unconfigured', deleted: 0, blocked: 0, batches: 0 });
    } finally {
      restore('ACQUISITION_RETENTION', previous);
      restore('ACQUISITION_RETENTION_TARGET', previousTarget);
      restore('ACQUISITION_RETENTION_EXECUTE', previousExecute);
      restore('ACQUISITION_RETENTION_DATABASE_URL', previousUrl);
    }
  });

  it('counts archive reads and create-only writes', async () => {
    const store = countingArchiveStore({
      async putIfAbsent(input) {
        return input.body.length === 4 ? 'created' : 'exists';
      },
      async head() {
        return { metadata: {} };
      },
      async get() {
        return { body: Buffer.from('abc'), metadata: {} };
      },
    });
    await store.putIfAbsent({ key: 'k', body: Buffer.from('cold'), metadata: {}, contentType: 'application/json', contentEncoding: 'identity' });
    await store.head('k');
    await store.get('k');
    expect(store.counts).toEqual({ gets: 1, heads: 1, puts: 1, getBytes: 3, putBytes: 4 });
  });
});

function restore(name: string, value: string | undefined): void {
  if (value == null) delete process.env[name];
  else process.env[name] = value;
}
