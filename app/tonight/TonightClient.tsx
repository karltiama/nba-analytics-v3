'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { GameCard, addDaysET, getTodayET, getDateLabel, type Game } from '@/components/betting';
import { GameCardSkeleton } from '@/components/betting/skeletons';
import { TonightStreaks, TonightStreaksTeaser } from '@/components/betting/TonightStreaks';
import { AppQueryProvider } from '@/lib/query/provider';
import { parseSlateDate } from '@/lib/pregame-matchup/href';
import { useScoreboard } from '@/lib/scoreboard/use-scoreboard';
import { useScoreboardContext } from '@/lib/scoreboard/use-scoreboard-context';
import { mergeTodaysGames } from '@/lib/scoreboard/slate-merge';
import { useStoredOdds } from '@/lib/dashboard/use-stored-odds';
import { acceptsStoredOdds, applyStoredOdds } from '@/lib/dashboard/stored-odds';

export function TonightClient({ signedIn }: { signedIn: boolean }) {
  return (
    <AppQueryProvider>
      <TonightSlate signedIn={signedIn} />
    </AppQueryProvider>
  );
}

/** Only a short window around today: this page is the live slate, not an archive. */
const MAX_DAYS_FROM_TODAY = 3;

function TonightSlate({ signedIn }: { signedIn: boolean }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const todayEt = getTodayET();
  const requested = parseSlateDate(searchParams.get('date'));
  const inWindow =
    requested != null &&
    requested >= addDaysET(todayEt, -MAX_DAYS_FROM_TODAY) &&
    requested <= addDaysET(todayEt, MAX_DAYS_FROM_TODAY);
  const date = inWindow ? requested : todayEt;

  const scoreboardQuery = useScoreboard(date);
  const scoreboard = scoreboardQuery.data?.status === 'ready' ? scoreboardQuery.data.response : null;
  const disabled = scoreboardQuery.data?.status === 'disabled';
  const loading = scoreboardQuery.isPending && !scoreboardQuery.data;
  const games = useMemo(() => mergeTodaysGames(scoreboard), [scoreboard]);

  const contextQuery = useScoreboardContext(date, scoreboard?.games ?? null, true, loading && date >= todayEt);
  const cardContext = contextQuery.data ?? null;

  const slateIds = games.map((g) => g.id).sort().join(',');
  const pregameIds = games
    .filter((g) => acceptsStoredOdds(g))
    .map((g) => g.id)
    .sort()
    .join(',');
  const oddsQuery = useStoredOdds({
    dateEt: date,
    slateKey: `${slateIds}|${pregameIds}`,
    enabled: pregameIds.length > 0,
  });
  const storedOdds = oddsQuery.data ?? {};

  const cards: Game[] = games.map((game) => {
    const priced = applyStoredOdds(game, storedOdds[game.id]);
    const withOdds = oddsQuery.isLoading ? { ...priced, oddsPending: true } : priced;
    if (!cardContext) return contextQuery.isLoading ? { ...withOdds, storyPending: true } : withOdds;
    const ctx = cardContext[game.id];
    return ctx ? { ...withOdds, pregameContext: ctx } : withOdds;
  });

  const goTo = (target: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (target === todayEt) params.delete('date');
    else params.set('date', target);
    const qs = params.toString();
    router.replace(qs ? `/tonight?${qs}` : '/tonight', { scroll: false });
  };
  const prev = addDaysET(date, -1);
  const next = addDaysET(date, 1);
  const canPrev = prev >= addDaysET(todayEt, -MAX_DAYS_FROM_TODAY);
  const canNext = next <= addDaysET(todayEt, MAX_DAYS_FROM_TODAY);
  // Only today and tomorrow have posted lines.
  const hasStreaks = date === todayEt || date === addDaysET(todayEt, 1);
  const dayLabel = getDateLabel(date);
  const heading = date === todayEt ? "Tonight's games" : `${dayLabel}'s games`;
  const signupHref = `/signup?next=${encodeURIComponent('/dashboard')}`;

  return (
    <>
      <div className="mb-6 sm:mb-8 max-w-3xl">
        <p className="text-xs font-semibold uppercase tracking-wider text-[#075B5C]">Live slate · no account needed</p>
        <h1 className="mt-2 font-display text-4xl sm:text-5xl font-extrabold tracking-tight uppercase" data-tonight-heading>
          {heading}
        </h1>
        <p className="mt-3 text-base sm:text-lg text-[#4a6366]">
          Every game with the story behind it: rest, who is out, recent form, and the lines that matter. Open any
          matchup for the full breakdown.
        </p>
      </div>

      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-1" role="group" aria-label="Choose a day">
          <button
            type="button"
            onClick={() => goTo(prev)}
            disabled={!canPrev}
            aria-label="Previous day"
            className="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-[#DCE9EA] bg-white hover:bg-[#f7f9f7] disabled:opacity-40"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="min-w-[6.5rem] text-center text-sm font-semibold">{dayLabel}</span>
          <button
            type="button"
            onClick={() => goTo(next)}
            disabled={!canNext}
            aria-label="Next day"
            className="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-[#DCE9EA] bg-white hover:bg-[#f7f9f7] disabled:opacity-40"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
        <span className="text-sm text-[#4a6366]">
          {loading ? 'Loading…' : `${cards.length} ${cards.length === 1 ? 'game' : 'games'}`}
        </span>
      </div>

      {hasStreaks ? <TonightStreaksTeaser date={date} /> : null}

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[...Array(6)].map((_, i) => (
            <GameCardSkeleton key={i} />
          ))}
        </div>
      ) : cards.length === 0 ? (
        <div className="rounded-2xl border border-[#DCE9EA] bg-white p-8 text-center shadow-sm" data-tonight-empty>
          <p className="text-lg font-semibold">
            {disabled || scoreboardQuery.isError
              ? 'The live slate is unavailable right now.'
              : `No NBA games ${date === todayEt ? 'tonight' : `on ${dayLabel}`}.`}
          </p>
          {canNext && !(disabled || scoreboardQuery.isError) ? (
            <button
              type="button"
              onClick={() => goTo(next)}
              className="mt-4 inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#075B5C] px-4 text-sm font-semibold text-[#075B5C] hover:bg-[#55ddb1]/20"
            >
              Check {getDateLabel(next).toLowerCase() === 'tomorrow' ? 'tomorrow' : getDateLabel(next)}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {cards.map((game, index) => (
            <div key={game.id} className="slide-up h-full" style={{ animationDelay: `${index * 50}ms` }}>
              <GameCard game={game} researchDate={date} presentation="scoreboard" />
            </div>
          ))}
        </div>
      )}

      {hasStreaks ? <TonightStreaks date={date} /> : null}

      {signedIn ? (
        <p className="mt-8 text-sm text-[#4a6366]">
          <Link href={`/dashboard?date=${date}`} className="font-semibold text-[#075B5C] hover:underline">
            Open this slate in your dashboard
          </Link>{' '}
          for filters, favorites and live updates.
        </p>
      ) : (
        <div
          className="fixed inset-x-0 bottom-0 z-40 border-t border-[#DCE9EA] bg-white/95 backdrop-blur-sm pb-[env(safe-area-inset-bottom)]"
          data-tonight-signup
        >
          <div className="mx-auto flex max-w-[1280px] flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
            <p className="text-sm text-[#4a6366]">
              <span className="font-semibold text-[#063f46]">Free account:</span> compare prop prices across your books,
              build parlays and see why they could fail.
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <Link
                href={`/login?next=${encodeURIComponent('/dashboard')}`}
                className="inline-flex min-h-[44px] items-center px-3 text-sm font-medium text-[#4a6366] hover:text-[#063f46]"
              >
                Sign in
              </Link>
              <Link
                href={signupHref}
                className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#55ddb1] px-4 text-sm font-semibold text-[#063f46] hover:bg-[#3dcc9f]"
              >
                Create free account
              </Link>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
