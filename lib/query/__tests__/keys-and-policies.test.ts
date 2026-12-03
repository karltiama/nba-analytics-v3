import { describe, expect, it } from 'vitest';
import { keepPreviousData } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import { plannedStaleTimes, recentFormQueryPolicy } from '@/lib/query/policies';
import { QueryHttpError } from '@/lib/query/http';

describe('query key factories', () => {
  it('keeps recent-form strip keys stable and isolates season/date/stat', () => {
    expect(queryKeys.recentForm.strip('pts', 15, '2026', '2026-12-03')).toEqual([
      'cc',
      'recent-form',
      'strip',
      '2026',
      '2026-12-03',
      'pts',
      15,
    ]);
    expect(queryKeys.recentForm.strip('reb', 15, '2026', '2026-12-03')).not.toEqual(
      queryKeys.recentForm.strip('pts', 15, '2026', '2026-12-03')
    );
    expect(queryKeys.recentForm.strip('pts', 15, '2025', '2026-12-03')).not.toEqual(
      queryKeys.recentForm.strip('pts', 15, '2026', '2026-12-03')
    );
    expect(queryKeys.recentForm.strip('pts', 15, '2026', '2026-12-04')).not.toEqual(
      queryKeys.recentForm.strip('pts', 15, '2026', '2026-12-03')
    );
  });

  it('requires user id on private profile keys', () => {
    expect(queryKeys.user.profile('abc')).toEqual(['cc', 'user', 'profile', 'abc']);
  });
});

describe('recent form query policy', () => {
  it('reuses fresh data and revalidates stale mounts without polling', () => {
    expect(recentFormQueryPolicy.staleTime).toBe(5 * 60_000);
    expect(recentFormQueryPolicy.gcTime).toBe(30 * 60_000);
    expect(recentFormQueryPolicy.refetchInterval).toBe(false);
    expect(recentFormQueryPolicy.refetchOnMount).toBe(true);
    expect(recentFormQueryPolicy.refetchOnWindowFocus).toBe(true);
    expect(recentFormQueryPolicy.placeholderData).toBe(keepPreviousData);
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
