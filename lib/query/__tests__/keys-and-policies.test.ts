import { describe, expect, it } from 'vitest';
import { keepPreviousData } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import {
  betFeedQueryPolicy,
  insightsQueryPolicy,
  plannedStaleTimes,
  recentFormQueryPolicy,
  scoreboardContextQueryPolicy,
  scoreboardQueryPolicy,
  storedOddsQueryPolicy,
} from '@/lib/query/policies';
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
  });

  it('isolates scoreboard and context by slate date', () => {
    expect(queryKeys.scoreboard.byDate('2026-12-03')).not.toEqual(
      queryKeys.scoreboard.byDate('2026-12-02')
    );
    expect(queryKeys.scoreboardContext.byDate('2026-12-03')[1]).toBe('scoreboard-context');
  });

  it('scopes bet feed and profile by account', () => {
    expect(queryKeys.betFeed.byDate('u1', '2026-12-03')).not.toEqual(
      queryKeys.betFeed.byDate('u2', '2026-12-03')
    );
    expect(queryKeys.user.profile('abc')).toEqual(['cc', 'user', 'profile', 'abc']);
  });
});

describe('dashboard query policies', () => {
  it('reuses fresh recent-form data and revalidates stale mounts without polling', () => {
    expect(recentFormQueryPolicy.staleTime).toBe(5 * 60_000);
    expect(recentFormQueryPolicy.refetchOnMount).toBe(true);
    expect(recentFormQueryPolicy.placeholderData).toBe(keepPreviousData);
  });

  it('does not keep previous scoreboard across dates via policy', () => {
    expect(scoreboardQueryPolicy).not.toHaveProperty('placeholderData');
    expect(scoreboardQueryPolicy.staleTime).toBe(15_000);
  });

  it('keeps stored-odds refresh bounded and insights season-scoped', () => {
    expect(storedOddsQueryPolicy.refetchInterval).toBe(120_000);
    expect(storedOddsQueryPolicy.staleTime).toBeLessThan(45 * 60_000);
    expect(insightsQueryPolicy.staleTime).toBe(plannedStaleTimes.insights);
    expect(scoreboardContextQueryPolicy.staleTime).toBe(plannedStaleTimes.scoreboardContext);
    expect(betFeedQueryPolicy.staleTime).toBe(plannedStaleTimes.betFeed);
  });

  it('does not retry auth or permanent client errors', () => {
    const retry = recentFormQueryPolicy.retry;
    expect(retry(0, new QueryHttpError('Unauthorized', 401, null))).toBe(false);
    expect(retry(0, new QueryHttpError('Nope', 404, null))).toBe(false);
    expect(retry(0, new QueryHttpError('Boom', 500, null))).toBe(true);
  });
});

describe('placeholder compatibility contract', () => {
  it('documents that previous-stat placeholders must not render under a new label', () => {
    // UI gate: TrendingPlayerStrip requires data.stat === selectedStat && !isPlaceholderData.
    expect(typeof keepPreviousData).toBe('function');
    expect(queryKeys.recentForm.strip('pts', 15, '2026', '2026-12-03')[5]).toBe('pts');
    expect(queryKeys.recentForm.strip('reb', 15, '2026', '2026-12-03')[5]).toBe('reb');
  });
});
