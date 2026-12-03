import { describe, expect, it } from 'vitest';
import { queryKeys } from '@/lib/query/keys';
import { userProfileQueryPolicy } from '@/lib/auth/use-user-profile';
import { plannedStaleTimes } from '@/lib/query/policies';

describe('user profile query coalescing contract', () => {
  it('scopes profile keys by account id (no public shared key)', () => {
    expect(queryKeys.user.profile('user-a')).not.toEqual(queryKeys.user.profile('user-b'));
    expect(queryKeys.user.profile('user-a')[0]).toBe('cc');
    expect(queryKeys.user.profile('user-a')).toContain('profile');
  });

  it('avoids polling and uses a bounded staleTime', () => {
    expect(userProfileQueryPolicy.staleTime).toBe(plannedStaleTimes.userProfile);
    expect(userProfileQueryPolicy.refetchInterval).toBe(false);
    expect(userProfileQueryPolicy.retry).toBe(false);
    expect(userProfileQueryPolicy.refetchOnMount).toBe(true);
  });
});
