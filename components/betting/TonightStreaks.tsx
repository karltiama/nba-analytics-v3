'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { MARKET_LABEL, VERDICT_LABEL, explorerHref, propStreaksQuery } from '@/lib/props/streaks/client';
import { MIN_STREAK, type PropStreak } from '@/lib/props/streaks/streaks';

const SHOWN = 4;
const ROW = '-mx-4 flex snap-x scroll-px-4 gap-3 overflow-x-auto px-4 pb-1 sm:-mx-6 sm:scroll-px-6 sm:px-6 lg:mx-0 lg:grid lg:grid-cols-4 lg:px-0';
const TILE = 'relative w-64 shrink-0 snap-start rounded-2xl border border-[#DCE9EA] bg-white p-4 shadow-sm lg:w-auto';

function StreakTile({ streak, date }: { streak: PropStreak; date: string }) {
  const latest = streak.recent.slice(0, MIN_STREAK).reverse();
  return (
    <Link href={explorerHref(streak, date)} className={`${TILE} block hover:border-[#075B5C]`} data-streak-tile>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="type-card-data min-w-0 truncate">{streak.player}</h3>
        <span className="type-metadata shrink-0">
          {streak.team} {streak.home ? 'vs' : 'at'} {streak.opponent}
        </span>
      </div>
      <p className="mt-1 font-display text-2xl font-extrabold leading-tight tracking-tight">{streak.streak} straight</p>
      <p className="type-body truncate">
        over {streak.line} {MARKET_LABEL[streak.market]}
      </p>
      <p className="mt-2 flex gap-1">
        <span className="sr-only">
          Last {latest.length} games, oldest first: {latest.map((game) => game.value).join(', ')}.
        </span>
        {latest.map((game) => (
          <span
            key={game.date}
            className="flex-1 rounded-md bg-[#55ddb1]/30 py-0.5 text-center text-sm font-semibold tabular-nums"
            aria-hidden="true"
          >
            {game.value}
          </span>
        ))}
      </p>
      <p className="type-metadata mt-2">
        {VERDICT_LABEL[streak.verdict]}
        {streak.questionable ? ' · Questionable tonight' : ''}
      </p>
    </Link>
  );
}

/**
 * Longest streaks, above the games. While lines are not posted it says so in one line, so the
 * feature does not vanish from the page. Nothing shows once no game is left to tip.
 */
export function TonightStreaks({ date, upcoming }: { date: string; upcoming: boolean }) {
  const { data, isPending } = useQuery(propStreaksQuery(date));
  const top = data?.streaks.slice(0, SHOWN) ?? [];
  if (!isPending && top.length === 0 && (!data || !upcoming)) return null;
  return (
    <section className="mb-7" aria-labelledby="tonight-streaks" data-tonight-streaks>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 id="tonight-streaks" className="font-display text-2xl font-extrabold uppercase tracking-tight">
          Prop streaks
        </h2>
        {top.length > 0 ? (
          <Link
            href={`/streaks?date=${date}`}
            className="type-interactive inline-flex min-h-[44px] items-center text-[#075B5C] hover:underline"
          >
            {data!.streaks.length > top.length ? `See all ${data!.streaks.length}` : 'See details'}
          </Link>
        ) : null}
      </div>
      {isPending ? (
        <div className={ROW} role="status" aria-label="Loading prop streaks">
          {[...Array(SHOWN)].map((_, index) => (
            <div key={index} className={`${TILE} h-[172px] animate-pulse motion-reduce:animate-none`} />
          ))}
        </div>
      ) : top.length === 0 ? (
        <p className="type-body rounded-2xl border border-[#DCE9EA] bg-white px-4 py-3" data-tonight-streaks-empty>
          {data?.games.with_lines === 0
            ? 'Player lines are not posted yet. Players on a run of five or more overs show up here once they are.'
            : 'No player has cleared their posted line in five straight games.'}
        </p>
      ) : (
        <div className={ROW}>
          {top.map((streak) => (
            <StreakTile key={streak.player_id} streak={streak} date={date} />
          ))}
        </div>
      )}
    </section>
  );
}
