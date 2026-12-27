'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { propStreaksQuery } from '@/lib/props/streaks/client';
import { StreakCard } from './StreakCard';

/** Top three streaks for a slate. Shows nothing until there is something to show. */
export function TonightStreaks({ date }: { date: string }) {
  const { data } = useQuery(propStreaksQuery(date));
  const top = data?.streaks.slice(0, 3) ?? [];
  if (top.length === 0) return null;
  return (
    <section className="mt-10" aria-labelledby="tonight-streaks" data-tonight-streaks>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 id="tonight-streaks" className="font-display text-3xl font-extrabold uppercase tracking-tight">
            Prop streaks
          </h2>
          <p className="type-secondary">Cleared the line now posted in five or more straight games.</p>
        </div>
        <Link
          href={`/streaks?date=${date}`}
          className="type-interactive inline-flex min-h-[44px] items-center text-[#075B5C] hover:underline"
        >
          See all {data?.streaks.length} streaks
        </Link>
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
        {top.map((streak) => (
          <StreakCard key={streak.player_id} streak={streak} date={date} />
        ))}
      </div>
    </section>
  );
}
