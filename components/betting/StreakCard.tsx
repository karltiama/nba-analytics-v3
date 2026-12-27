import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { formatAmericanOdds } from '@/lib/betting/market-movement-format';
import { bookLabel } from '@/lib/pregame-matchup/odds-consensus';
import { MARKET_LABEL, VERDICT_LABEL, contextLine, explorerHref } from '@/lib/props/streaks/client';
import type { PropStreak, StreakVerdict } from '@/lib/props/streaks/streaks';

const VERDICT_CLASS: Record<StreakVerdict, string> = {
  backed_up: 'bg-[#55ddb1]/25 text-[#075B5C]',
  mixed: 'bg-[#e6ecee] text-[#4a6366]',
  new: 'bg-[#fdebd3] text-[#7a4a06]',
  early: 'bg-[#e6ecee] text-[#4a6366]',
};

function tipTime(iso: string): string {
  return `${new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} ET`;
}

export function StreakCard({ streak, date }: { streak: PropStreak; date: string }) {
  const market = MARKET_LABEL[streak.market];
  // Oldest first, so the row reads left to right toward tonight.
  const recent = [...streak.recent].reverse();
  return (
    <article className="flex h-full flex-col rounded-2xl border border-[#DCE9EA] bg-white p-4 shadow-sm sm:p-5" data-streak-card>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="type-card-data truncate">{streak.player}</h3>
          <p className="type-metadata">
            {streak.team} {streak.home ? 'vs' : 'at'} {streak.opponent} · {tipTime(streak.start_time)}
          </p>
        </div>
        {streak.questionable ? (
          <span className="type-badge shrink-0 rounded-full bg-[#fdebd3] px-2.5 py-1 text-[#7a4a06]">Questionable</span>
        ) : null}
      </div>

      <p className="mt-3 font-display text-2xl font-extrabold leading-tight tracking-tight">
        Over {streak.line} {market} in {streak.streak} straight
      </p>

      <ol className="mt-3 grid grid-cols-5 gap-1.5" aria-label={`Last ${recent.length} games played, ${market}, oldest first`}>
        {recent.map((game) => (
          <li
            key={game.date}
            className={`min-w-0 rounded-lg px-1 py-1.5 text-center ${game.value > streak.line ? 'bg-[#55ddb1]/30' : 'bg-[#eef2f2]'}`}
          >
            <span className={`block text-lg leading-6 tabular-nums ${game.value > streak.line ? 'font-semibold' : 'text-[#4a6366]'}`}>
              {game.value}
              <span className="sr-only">{game.value > streak.line ? ', over' : ', not over'}</span>
            </span>
            <span className="type-metadata block truncate">
              {game.home ? 'vs' : 'at'} {game.opponent}
            </span>
          </li>
        ))}
      </ol>

      <div className="mt-4">
        <span className={`type-badge inline-block rounded-full px-2.5 py-1 ${VERDICT_CLASS[streak.verdict]}`}>
          {VERDICT_LABEL[streak.verdict]}
        </span>
        <p className="type-secondary mt-2">{contextLine(streak)}</p>
      </div>

      <div className="mt-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-4">
        <p className="type-secondary">
          Best over price{' '}
          <span className="font-semibold text-[#063f46]">{formatAmericanOdds(streak.best_price.odds)}</span>{' '}
          {bookLabel(streak.best_price.book)}
        </p>
        <Link
          href={explorerHref(streak, date)}
          className="type-interactive inline-flex min-h-[44px] items-center gap-1 text-[#075B5C] hover:underline"
          aria-label={`Compare ${streak.player} ${market} lines`}
        >
          Compare lines
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </div>
    </article>
  );
}

export function StreakCardSkeleton() {
  return <div className="h-72 animate-pulse rounded-2xl border border-[#DCE9EA] bg-white" aria-hidden="true" />;
}
