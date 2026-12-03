import { describe, expect, it } from 'vitest';
import { queryKeys } from '@/lib/query/keys';
import { plannedStaleTimes, recentFormQueryPolicy } from '@/lib/query/policies';
import { QueryHttpError } from '@/lib/query/http';

describe('query key factories', () => {
  it('keeps recent-form strip keys stable and stat-isolated', () => {
    expect(queryKeys.recentForm.strip('pts', 15)).toEqual(['cc', 'recent-form', 'strip', 'pts', 15]);
    expect(queryKeys.recentForm.strip('reb', 15)).not.toEqual(queryKeys.recentForm.strip('pts', 15));
  });

  it('requires user id on private profile keys', () => {
    expect(queryKeys.user.profile('abc')).toEqual(['cc', 'user', 'profile', 'abc']);
  });
});

describe('recent form query policy', () => {
  it('uses a 5-minute staleTime and does not poll', () => {
    expect(recentFormQueryPolicy.staleTime).toBe(5 * 60_000);
    expect(recentFormQueryPolicy.gcTime).toBe(30 * 60_000);
    expect(recentFormQueryPolicy.refetchInterval).toBe(false);
    expect(recentFormQueryPolicy.refetchOnMount).toBe(false);
  });

  it('does not retry auth or permanent client errors', () => {
    const retry = recentFormQueryPolicy.retry;
    expect(retry(0, new QueryHttpError('Unauthorized', 401, null))).toBe(false);
    expect(retry(0, new QueryHttpError('Nope', 404, null))).toBe(false);
    expect(retry(0, new QueryHttpError('Boom', 500, null))).toBe(true);
    expect(retry(2, new QueryHttpError('Boom', 500, null))).toBe(false);
  });

  it('documents planned stale times for future migrations', () => {
    expect(plannedStaleTimes.liveScoreboard).toBeLessThan(plannedStaleTimes.recentForm);
    expect(plannedStaleTimes.immutableHistorical).toBeGreaterThan(plannedStaleTimes.userProfile);
  });
});
