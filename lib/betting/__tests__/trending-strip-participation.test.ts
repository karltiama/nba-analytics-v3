import { beforeEach, describe, expect, it, vi } from 'vitest';
import { playedCountingPredicate } from '@/lib/players/recent-windows';

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
}));

vi.mock('@/lib/season', async () => {
  const actual = await vi.importActual<typeof import('@/lib/season')>('@/lib/season');
  return {
    ...actual,
    getAnalyticsSeason: vi.fn(() => '2026'),
  };
});

import { query } from '@/lib/db';
import { getTrendingPlayersFromAnalytics, getTrendingPlayersStrip } from '@/lib/betting/queries';

const mockQuery = query as ReturnType<typeof vi.fn>;

describe('trending strip / insights participation (PERF.2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue([]);
  });

  it('applies playedCountingPredicate before L5 row_number for the strip', async () => {
    await getTrendingPlayersStrip('pts', 15, '2026-10-24');
    const [sql] = mockQuery.mock.calls[0];
    const text = String(sql);
    expect(text).toContain(playedCountingPredicate('pgl'));
    expect(text).not.toMatch(/pgl\.points IS NOT NULL/);
    // Ranking window must sit outside the participation filter (predicate in WHERE, then rn <= 5).
    expect(text).toMatch(/ROW_NUMBER\(\) OVER[\s\S]*WHERE sub\.rn <= 5/);
  });

  it('filters eligible players before season-wide L5 / team windows', async () => {
    await getTrendingPlayersStrip('pts', 15);
    const text = String(mockQuery.mock.calls[0][0]);
    expect(text).toMatch(/WITH eligible AS \(/);
    expect(text).toMatch(/FROM eligible e/);
    const eligibleIdx = text.indexOf('WITH eligible AS');
    const l5Idx = text.indexOf('player_l5 AS');
    expect(eligibleIdx).toBeGreaterThanOrEqual(0);
    expect(l5Idx).toBeGreaterThan(eligibleIdx);
  });

  it('skips season_3pm log scan for non-3pm tabs', async () => {
    await getTrendingPlayersStrip('pts', 15);
    const text = String(mockQuery.mock.calls[0][0]);
    expect(text).not.toMatch(/season_3pm AS/);
    expect(text).toMatch(/0::numeric AS s_3pm/);
  });

  it('includes season_3pm only for the 3pm tab', async () => {
    await getTrendingPlayersStrip('3pm', 15);
    const text = String(mockQuery.mock.calls[0][0]);
    expect(text).toMatch(/season_3pm AS/);
    expect(text).toContain(playedCountingPredicate('pgl'));
  });

  it('resolves next_game from the ranked LIMIT set, not all player_team rows', async () => {
    await getTrendingPlayersStrip('reb', 10);
    const text = String(mockQuery.mock.calls[0][0]);
    expect(text).toMatch(/ranked AS \(/);
    expect(text).toMatch(/FROM ranked r/);
    expect(text).toMatch(/ORDER BY ABS\(r\.l5_avg - r\.season_avg\) DESC, r\.player_id ASC/);
  });

  it('applies playedCountingPredicate for insights trending L5', async () => {
    await getTrendingPlayersFromAnalytics(5);
    const text = String(mockQuery.mock.calls[0][0]);
    expect(text).toContain(playedCountingPredicate('pgl'));
    expect(text).not.toMatch(/pgl\.points IS NOT NULL/);
  });
});
