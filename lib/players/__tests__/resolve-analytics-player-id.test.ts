import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.fn();
const queryOne = vi.fn();

vi.mock('@/lib/db', () => ({
  query: (...args: unknown[]) => query(...args),
  queryOne: (...args: unknown[]) => queryOne(...args),
}));

import { resolveAnalyticsPlayerId } from '../analytics-queries';

describe('resolveAnalyticsPlayerId', () => {
  beforeEach(() => {
    query.mockReset();
    queryOne.mockReset();
  });

  it('returns a direct analytics/BDL player id', async () => {
    queryOne.mockResolvedValueOnce({ player_id: '15' });
    await expect(resolveAnalyticsPlayerId('15')).resolves.toBe('15');
    expect(query).not.toHaveBeenCalled();
  });

  it('resolves a supported NBA id through player_provider_ids', async () => {
    queryOne.mockResolvedValueOnce(null);
    query.mockResolvedValueOnce([{ player_id: '15' }]);
    await expect(resolveAnalyticsPlayerId('203507')).resolves.toBe('15');
    expect(String(query.mock.calls[0]?.[0])).toContain('player_provider_ids');
  });

  it('returns null for an ambiguous NBA mapping', async () => {
    queryOne.mockResolvedValueOnce(null);
    query.mockResolvedValueOnce([{ player_id: '15' }, { player_id: '999' }]);
    await expect(resolveAnalyticsPlayerId('203507')).resolves.toBeNull();
  });

  it('falls back to a unique provider_id_map balldontlie internal_id', async () => {
    queryOne.mockResolvedValueOnce(null);
    query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ provider_id: '15' }]);
    await expect(resolveAnalyticsPlayerId('203507')).resolves.toBe('15');
  });

  it('returns null for missing and blank identities without guessing', async () => {
    queryOne.mockResolvedValueOnce(null);
    query.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await expect(resolveAnalyticsPlayerId('99999999')).resolves.toBeNull();
    await expect(resolveAnalyticsPlayerId('   ')).resolves.toBeNull();
  });

  it('returns null when provider_id_map is permission-denied (restricted role)', async () => {
    queryOne.mockResolvedValueOnce(null);
    query
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied for table provider_id_map'), { code: '42501' })
      );
    await expect(resolveAnalyticsPlayerId('999999999')).resolves.toBeNull();
  });

  it('does not query public.players', async () => {
    queryOne.mockResolvedValueOnce(null);
    query.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await resolveAnalyticsPlayerId('1629029');
    const sql = [...queryOne.mock.calls, ...query.mock.calls].map((call) => String(call[0])).join('\n');
    expect(sql).not.toMatch(/public\.players/i);
  });
});
