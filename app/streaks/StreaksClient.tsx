'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { addDaysET, getTodayET } from '@/components/betting';
import { StreakCard, StreakCardSkeleton } from '@/components/betting/StreakCard';
import { MARKET_LABEL, propStreaksQuery } from '@/lib/props/streaks/client';
import { STREAK_MARKETS, sortStreaks, type StreakMarket, type StreakSort } from '@/lib/props/streaks/streaks';
import { AppQueryProvider } from '@/lib/query/provider';

export function StreaksClient() {
  return (
    <AppQueryProvider>
      <Streaks />
    </AppQueryProvider>
  );
}

function chipClass(selected: boolean): string {
  return `type-interactive inline-flex min-h-[44px] shrink-0 items-center rounded-lg border px-4 ${
    selected ? 'border-[#063f46] bg-[#063f46] text-white' : 'border-[#DCE9EA] bg-white hover:bg-[#f7f9f7]'
  }`;
}

function capturedAt(iso: string): string {
  return `${new Date(iso).toLocaleString('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })} ET`;
}

function Streaks() {
  const router = useRouter();
  const today = getTodayET();
  const tomorrow = addDaysET(today, 1);
  const date = useSearchParams().get('date') === tomorrow ? tomorrow : today;
  const [market, setMarket] = useState<StreakMarket | 'all'>('all');
  const [sort, setSort] = useState<StreakSort>('longest');
  const { data, isPending, isError } = useQuery(propStreaksQuery(date));

  const all = data?.streaks ?? [];
  const markets = STREAK_MARKETS.filter((key) => all.some((streak) => streak.market === key));
  // A refresh can drop the chosen market, so fall back to everything instead of an empty grid.
  const active = market !== 'all' && markets.includes(market) ? market : 'all';
  const shown = sortStreaks(active === 'all' ? all : all.filter((streak) => streak.market === active), sort);

  const empty = isError
    ? 'Streaks are unavailable right now.'
    : data?.games.scheduled === 0
      ? `No NBA games ${date === today ? 'today' : 'tomorrow'}.`
      : data?.games.with_lines === 0
        ? date === today
          ? 'No lines are open for today’s remaining games.'
          : 'Lines for tomorrow are not posted yet.'
        : 'No player has cleared their posted line in five straight games.';

  return (
    <>
      <div className="mb-6 max-w-3xl sm:mb-8">
        <h1 className="font-display text-4xl font-extrabold uppercase tracking-tight sm:text-5xl">Prop streaks</h1>
        <p className="mt-3 text-base text-[#4a6366] sm:text-lg">
          Players who cleared the line now posted in five or more straight games played, next to what the rest of their
          season says about it.
        </p>
      </div>

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2" role="group" aria-label="Choose a day">
          {[today, tomorrow].map((day) => (
            <button
              key={day}
              type="button"
              aria-pressed={date === day}
              onClick={() => router.replace(day === today ? '/streaks' : `/streaks?date=${day}`, { scroll: false })}
              className={chipClass(date === day)}
            >
              {day === today ? 'Today' : 'Tomorrow'}
            </button>
          ))}
        </div>
        {all.length > 1 ? (
          <label className="type-secondary flex items-center gap-2">
            Sort by
            <select
              value={sort}
              onChange={(event) => setSort(event.target.value as StreakSort)}
              className="type-interactive min-h-[44px] rounded-lg border border-[#DCE9EA] bg-white px-3 text-[#063f46]"
            >
              <option value="longest">Longest streak</option>
              <option value="consistent">Most consistent this season</option>
            </select>
          </label>
        ) : null}
      </div>
      {markets.length > 1 ? (
        <div className="-mx-4 mb-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0" role="group" aria-label="Filter by stat">
          {(['all', ...markets] as const).map((key) => (
            <button key={key} type="button" aria-pressed={active === key} onClick={() => setMarket(key)} className={chipClass(active === key)}>
              {key === 'all' ? 'All stats' : MARKET_LABEL[key].replace(/^./, (first) => first.toUpperCase())}
            </button>
          ))}
        </div>
      ) : null}

      {isPending ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3" aria-label="Loading streaks" role="status">
          {[...Array(6)].map((_, index) => (
            <StreakCardSkeleton key={index} />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <div className="rounded-2xl border border-[#DCE9EA] bg-white p-8 text-center shadow-sm" data-streaks-empty>
          <p className="text-lg font-semibold">{empty}</p>
          <Link href="/tonight" className="type-interactive mt-4 inline-flex min-h-[44px] items-center text-[#075B5C] hover:underline">
            See the games
          </Link>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {shown.map((streak) => (
            <StreakCard key={streak.player_id} streak={streak} date={date} />
          ))}
        </div>
      )}

      <div className="type-secondary mt-8 max-w-3xl space-y-2">
        <p>
          Every game is measured against the line posted now, not the line posted that night. Each player is
          listed once, for the stat with their longest streak. Lines one book posts alone and overs priced shorter
          than −200 are left out, and so are players listed out or doubtful. Games a player sat out are skipped.
        </p>
        {/* From the backtest on stored closing lines, 2026-11-02 to 2026-12-26: 158 of 317. */}
        <p>
          A streak describes past games. It does not predict the next one. We checked 317 lines where a player was on
          a run like these between Nov 2 and Dec 26, and the over hit 158 times, about half.
        </p>
        {data?.lines_at ? <p>Lines captured {capturedAt(data.lines_at)} or later.</p> : null}
      </div>
    </>
  );
}
