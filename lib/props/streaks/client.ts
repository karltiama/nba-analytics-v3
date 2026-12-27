import { queryOptions } from '@tanstack/react-query';
import { MS } from '@/lib/query/policies';
import type { PropStreaksResult } from './load';
import { ROLE_MINUTES, type PropStreak, type StreakMarket } from './streaks';

export type PropStreaksResponse = PropStreaksResult & { date: string };

export const MARKET_LABEL: Record<StreakMarket, string> = {
  points: 'points',
  rebounds: 'rebounds',
  assists: 'assists',
  threes: 'threes',
  points_rebounds_assists: 'pts + reb + ast',
};

export function propStreaksQuery(date: string) {
  return queryOptions({
    queryKey: ['cc', 'prop-streaks', 'date', date] as const,
    queryFn: async ({ signal }): Promise<PropStreaksResponse> => {
      const res = await fetch(`/api/props/streaks?date=${date}`, { signal });
      if (!res.ok) throw Object.assign(new Error('prop streaks unavailable'), { status: res.status });
      return (await res.json()) as PropStreaksResponse;
    },
    staleTime: 2 * MS.minute,
    refetchInterval: 5 * MS.minute,
  });
}

export function explorerHref(streak: PropStreak, date: string): string {
  const params = new URLSearchParams({
    date,
    game_id: streak.game_id,
    player_name: streak.player,
    prop_type: streak.market,
    side: 'over',
  });
  return `/betting/props-explorer?${params}`;
}

/** What the games before the run say about it, in one sentence. */
export function contextLine(streak: PropStreak): string {
  const { overs, games } = streak.earlier;
  const role =
    streak.minutes && streak.minutes.last5 - streak.minutes.earlier >= ROLE_MINUTES
      ? ` Playing ${Math.round(streak.minutes.last5 - streak.minutes.earlier)} more minutes a game over the last five.`
      : '';
  if (streak.verdict === 'early') {
    return games === 0
      ? `Every game this season is part of the run, so there is nothing earlier to compare.${role}`
      : `Only ${games} earlier ${games === 1 ? 'game' : 'games'} this season to compare with.${role}`;
  }
  const record = `${overs} of ${games} games before the run`;
  if (streak.verdict === 'backed_up') return `Not only a hot week: also cleared this line in ${record}.${role}`;
  if (streak.verdict === 'mixed') return `Close to a coin flip earlier: cleared this line in ${record}.${role}`;
  return `New for this player: cleared this line in just ${record}.${role}`;
}

export const VERDICT_LABEL = {
  backed_up: 'Backed up by the season',
  mixed: 'Mixed season',
  new: 'Out of character',
  early: 'Small sample',
} as const;
