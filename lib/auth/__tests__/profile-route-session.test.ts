import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryOne = vi.fn();
const withVerifiedDatabaseUser = vi.fn(async (_auth: unknown, fn: () => unknown) => fn());
const resolveSupabaseAuth = vi.fn();

vi.mock('@/lib/db', () => ({
  queryOne: (...args: unknown[]) => queryOne(...args),
  query: vi.fn(),
}));

vi.mock('@/lib/db/session-context', () => ({
  withVerifiedDatabaseUser: (...args: unknown[]) => withVerifiedDatabaseUser(...args),
}));

vi.mock('@/lib/auth/supabase-user', () => ({
  resolveSupabaseAuth: (...args: unknown[]) => resolveSupabaseAuth(...args),
}));

describe('profile GET session binding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveSupabaseAuth.mockResolvedValue({
      ok: true,
      auth: { userId: '11111111-1111-4111-8111-111111111111', email: 'a@b.co' },
      withAuthCookies: (res: Response) => res,
    });
  });

  it('reads under withVerifiedDatabaseUser and does not insert when SELECT returns a row', async () => {
    queryOne.mockResolvedValueOnce({
      id: '11111111-1111-4111-8111-111111111111',
      username: 'ace',
      display_name: 'Ace',
      avatar_url: null,
      timezone: 'America/New_York',
      onboarding_completed_at: null,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    });
    const { GET } = await import('@/app/api/user/profile/route');
    const res = await GET(new Request('http://localhost/api/user/profile') as never);
    expect(res.status).toBe(200);
    expect(withVerifiedDatabaseUser).toHaveBeenCalled();
    expect(queryOne).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.profile.username).toBe('ace');
  });

  it('maps RLS failures to 403 instead of inventing a missing profile', async () => {
    withVerifiedDatabaseUser.mockRejectedValueOnce(
      new Error('new row violates row-level security policy for table "profiles"')
    );
    vi.resetModules();
    const { GET } = await import('@/app/api/user/profile/route');
    const res = await GET(new Request('http://localhost/api/user/profile') as never);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('PROFILE_FORBIDDEN');
  });
});
