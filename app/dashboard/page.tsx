'use client';

import { use, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  GameCard,
  AIInsightPanel,
  FilterBar,
  getTodayET,
  getDateLabel,
  TrendingPlayerStrip,
  UnauthorizedPanel,
  type Game,
  type Insight,
  type SortOption,
} from '@/components/betting';
import { GettingStartedChecklist } from '@/components/onboarding/GettingStartedChecklist';
import { BetFeed } from '@/components/feed/BetFeed';
import { ExistingUserPrompt } from '@/components/onboarding/ProductTourDialog';
import { GameCardSkeleton, SlateFreshnessSkeleton } from '@/components/betting/skeletons';
import { LiveUpdatesBar, LiveUpdatesPanel, type LiveUpdatesStatus } from '@/components/betting/LiveUpdates';
import { PUBLIC_FOUNDING_PRO_PURCHASE_CTA } from '@/components/betting/FoundingProUpgradeLink';
import { filterSlateGames } from '@/lib/betting/slate-filters';
import { parseSlateDate } from '@/lib/pregame-matchup/href';
import { useScoreboard } from '@/lib/scoreboard/use-scoreboard';
import { useScoreboardContext } from '@/lib/scoreboard/use-scoreboard-context';
import { slateFreshnessLabel } from '@/lib/scoreboard/card-context/client';
import { useStoredOdds } from '@/lib/dashboard/use-stored-odds';
import { useLiveUpdates } from '@/lib/dashboard/use-live-updates';
import { isInsightsUnauthorized, useBettingInsights } from '@/lib/betting/use-insights';
import {
  todaysGamesCountLabel,
  todaysGamesEmptyView,
  scoreboardRetryDelayMs,
  type ScoreboardCoverage,
} from '@/lib/scoreboard/empty-state';
import {
  mergeTodaysGames,
  type ScoreboardSlateAvailability,
} from '@/lib/scoreboard/slate-merge';
import {
  OPENING_NIGHT_DATE_LABEL,
  OPENING_NIGHT_EMPTY_COPY,
  OPENING_NIGHT_ERROR_COPY,
  OPENING_NIGHT_HEADING,
  OPENING_NIGHT_SECTION_NOTICE,
  decideOpeningNightPreview,
  isRenderableOpeningNightCard,
} from '@/lib/dashboard/opening-night-preview';
import { acceptsStoredOdds, applyStoredOdds } from '@/lib/dashboard/stored-odds';
import { scoreboardPollDelayMs } from '@/lib/scoreboard/client';

type PageProps = {
  params?: Promise<Record<string, string | string[]>>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default function BettingDashboard(props: PageProps) {
  if (props.params) use(props.params);
  if (props.searchParams) use(props.searchParams);

  const searchParams = useSearchParams();
  const router = useRouter();
  const [searchValue, setSearchValue] = useState('');
  const [sortBy, setSortBy] = useState<SortOption>('time');
  const [showFavoritesOnly, setShowFavoritesOnly] = useState(false);
  const [showCloseMatchups, setShowCloseMatchups] = useState(false);
  const [favoriteTeams, setFavoriteTeams] = useState<string[]>([]);
  const [todayEt, setTodayEt] = useState(() => getTodayET());
  const [previewGames, setPreviewGames] = useState<Game[] | null>(null);
  const [previewState, setPreviewState] = useState<'idle' | 'loading' | 'ready' | 'empty' | 'error'>('idle');
  const [slateSummary, setSlateSummary] = useState<string | null>(null);
  const [slateSummaryHint, setSlateSummaryHint] = useState<string | null>(null);
  const [slateEntitlementRequired, setSlateEntitlementRequired] = useState(false);
  const [slateBriefingEligible, setSlateBriefingEligible] = useState(false);
  const [slateSummaryLoading, setSlateSummaryLoading] = useState(true);

  const selectedDate = useMemo(
    () => parseSlateDate(searchParams.get('date')) ?? getTodayET(),
    [searchParams]
  );

  const handleDateChange = useCallback(
    (date: string) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set('date', date);
      router.replace(`/dashboard?${params.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  useEffect(() => {
    if (!parseSlateDate(searchParams.get('date'))) {
      const params = new URLSearchParams(searchParams.toString());
      params.set('date', getTodayET());
      router.replace(`/dashboard?${params.toString()}`, { scroll: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scoreboardQuery = useScoreboard(selectedDate);
  const scoreboardData = scoreboardQuery.data;
  const scoreboard =
    scoreboardData?.status === 'ready' ? scoreboardData.response : null;
  const scoreboardCoverage: ScoreboardCoverage | null =
    scoreboardData?.status === 'ready' ? scoreboardData.coverage : null;

  const scoreboardAvailability: ScoreboardSlateAvailability = scoreboardQuery.isPending && !scoreboardData
    ? 'loading'
    : scoreboardData?.status === 'disabled'
      ? 'disabled'
      : scoreboardQuery.isError && !scoreboardData
        ? 'error'
        : scoreboardData?.status === 'ready'
          ? 'ready'
          : scoreboardQuery.isError
            ? 'error'
            : 'loading';

  const slateGames = useMemo(() => mergeTodaysGames(scoreboard), [scoreboard]);
  const scoreboardPollDelay = scoreboardPollDelayMs(scoreboard?.games);

  const insightsQuery = useBettingInsights();
  const unauthorized = isInsightsUnauthorized(insightsQuery.error);
  const insights: Insight[] = insightsQuery.data?.insights ?? [];

  const liveUpdatesQuery = useLiveUpdates({ dateEt: selectedDate, enabled: true });
  const liveUpdatesStatus: LiveUpdatesStatus = liveUpdatesQuery.data
    ? 'ready'
    : liveUpdatesQuery.isError
      ? 'error'
      : 'loading';
  const scrollToGame = useCallback((gameId: string) => {
    const card = document.getElementById(`game-${gameId}`);
    if (!card) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    card.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  }, []);
  // Hide the locked briefing while Founding Pro cannot be bought; the column shows live updates instead.
  const showAiPanel = !slateEntitlementRequired || PUBLIC_FOUNDING_PRO_PURCHASE_CTA;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/user/settings', { credentials: 'include' });
        if (!res.ok) return;
        const data = (await res.json()) as { settings?: { favoriteTeams?: string[] } };
        if (!cancelled && Array.isArray(data.settings?.favoriteTeams)) {
          setFavoriteTeams(data.settings.favoriteTeams);
        }
      } catch {
        /* guest / no settings */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    setSlateSummaryLoading(true);
    setSlateSummaryHint(null);
    setSlateEntitlementRequired(false);

    (async () => {
      try {
        const res = await fetch(
          `/api/betting/ai-slate-insights?date=${encodeURIComponent(selectedDate)}`,
          { signal: ac.signal }
        );
        const data = await res.json();
        if (data.error === 'ENTITLEMENT_REQUIRED' || res.status === 403) {
          setSlateSummary(null);
          setSlateBriefingEligible(false);
          setSlateEntitlementRequired(true);
          setSlateSummaryHint(null);
        } else if (data.eligible === false || data.code === 'OFFSEASON' || data.code === 'NO_SLATE') {
          setSlateSummary(null);
          setSlateBriefingEligible(false);
          setSlateEntitlementRequired(false);
          setSlateSummaryHint(
            typeof data.message === 'string' ? data.message : 'Briefing unavailable during offseason'
          );
        } else if (data.summary && typeof data.summary === 'string') {
          setSlateSummary(data.summary);
          setSlateBriefingEligible(true);
          setSlateSummaryHint(null);
        } else {
          setSlateSummary(null);
          setSlateBriefingEligible(false);
          setSlateSummaryHint(
            typeof data.message === 'string'
              ? data.message
              : data.code === 'NO_OPENAI_KEY'
                ? 'Slate briefing is unavailable right now.'
                : data.code === 'OPENAI_ERROR'
                  ? 'Could not load the slate briefing. Try again later.'
                  : 'Summary unavailable.'
          );
        }
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return;
        setSlateSummary(null);
        setSlateSummaryHint('Could not load slate summary.');
      } finally {
        if (!ac.signal.aborted) setSlateSummaryLoading(false);
      }
    })();

    return () => ac.abort();
  }, [selectedDate]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') setTodayEt(getTodayET());
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  const previewGate = decideOpeningNightPreview({
    todayEt,
    selectedDate,
    availability: scoreboardAvailability,
    presentableScoreboardGames: slateGames.length,
  });

  useEffect(() => {
    if (previewGate.kind !== 'preview') {
      setPreviewGames(null);
      setPreviewState('idle');
      return;
    }
    const ac = new AbortController();
    setPreviewState('loading');
    (async () => {
      try {
        const res = await fetch('/api/dashboard/opening-night-preview', { signal: ac.signal });
        const body: unknown = await res.json().catch(() => null);
        if (ac.signal.aborted) return;
        const games =
          body && typeof body === 'object' && Array.isArray((body as { games?: unknown }).games)
            ? (body as { games: Game[] }).games.filter(isRenderableOpeningNightCard)
            : null;
        if (!res.ok || games == null) {
          setPreviewGames(null);
          setPreviewState('error');
          return;
        }
        setPreviewGames(games);
        setPreviewState(games.length === 0 ? 'empty' : 'ready');
      } catch (err) {
        if (ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
        setPreviewGames(null);
        setPreviewState('error');
      }
    })();
    return () => ac.abort();
  }, [previewGate.kind, selectedDate, todayEt]);

  const previewActive = previewGate.kind === 'preview';
  const previewPending = previewActive && (previewState === 'idle' || previewState === 'loading');

  const scoreboardRetryNeeded =
    scoreboardAvailability !== 'loading' &&
    scoreboardPollDelay == null &&
    scoreboardRetryDelayMs({
      availability:
        scoreboardAvailability === 'disabled'
          ? 'disabled'
          : scoreboardAvailability === 'error'
            ? 'error'
            : 'ready',
      unfilteredCount: slateGames.length,
      coverageState: scoreboardCoverage?.state ?? null,
      selectedDate,
      todayEt,
      consecutiveFailures: 1,
    }) != null;

  const retryFailures = useRef(0);
  useEffect(() => {
    if (!scoreboardRetryNeeded) {
      retryFailures.current = 0;
      return;
    }
    let timer = 0;
    const arm = () => {
      const delay = scoreboardRetryDelayMs({
        availability:
          scoreboardAvailability === 'disabled'
            ? 'disabled'
            : scoreboardAvailability === 'error'
              ? 'error'
              : 'ready',
        unfilteredCount: slateGames.length,
        coverageState: scoreboardCoverage?.state ?? null,
        selectedDate,
        todayEt,
        consecutiveFailures: Math.max(1, retryFailures.current),
      });
      if (delay == null) return;
      timer = window.setTimeout(() => {
        if (document.visibilityState === 'hidden') {
          arm();
          return;
        }
        void scoreboardQuery.refetch().then((result) => {
          if (result.isError || (result.data?.status === 'ready' && result.data.response.games.length === 0)) {
            retryFailures.current += 1;
          } else {
            retryFailures.current = 0;
          }
          arm();
        });
      }, delay);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [
    scoreboardRetryNeeded,
    selectedDate,
    todayEt,
    scoreboardAvailability,
    slateGames.length,
    scoreboardCoverage?.state,
    scoreboardQuery,
  ]);

  const contextQuery = useScoreboardContext(
    selectedDate,
    scoreboardAvailability === 'ready' ? scoreboard?.games : null,
    !previewActive,
    scoreboardAvailability === 'loading' && selectedDate >= todayEt
  );
  const cardContext = contextQuery.data ?? null;

  const slateIds = useMemo(() => slateGames.map((game) => game.id).sort().join(','), [slateGames]);
  const applicablePregameIds = useMemo(
    () =>
      slateGames
        .filter((game) => acceptsStoredOdds(game))
        .map((game) => game.id)
        .sort()
        .join(','),
    [slateGames]
  );
  const oddsQuery = useStoredOdds({
    dateEt: selectedDate,
    slateKey: `${slateIds}|${applicablePregameIds}`,
    enabled: !previewActive && applicablePregameIds.length > 0,
  });
  const storedOdds = oddsQuery.data ?? {};

  const previewList = previewActive && previewState === 'ready' ? previewGames ?? [] : slateGames;
  const listGames = previewList.map((game) => {
    const priced = applyStoredOdds(game, storedOdds[game.id]);
    if (previewActive) return priced;
    const withOdds = oddsQuery.isLoading ? { ...priced, oddsPending: true } : priced;
    if (!cardContext) return contextQuery.isLoading ? { ...withOdds, storyPending: true } : withOdds;
    const ctx = cardContext[game.id];
    return ctx ? { ...withOdds, pregameContext: ctx } : withOdds;
  });

  const slateFreshness =
    !previewActive && cardContext && slateGames.some((game) => cardContext[game.id]?.story)
      ? slateFreshnessLabel({
          linesAt: Object.values(storedOdds).map((odds) => odds?.storedAt),
          injuriesAt: Object.values(cardContext).map((context) => context.asOf),
        })
      : null;

  const freshnessPending =
    !previewActive &&
    (scoreboardAvailability === 'loading' || (contextQuery.isLoading && applicablePregameIds.length > 0));

  const filteredGames = filterSlateGames({
    games: listGames,
    searchValue,
    showCloseMatchups,
    isClose: (game) => game.isClose,
    showFavoritesOnly,
    favoriteTeams,
  });

  const sortedGames = [...filteredGames].sort((a, b) => {
    switch (sortBy) {
      case 'spread':
        return Math.abs(a.homeOdds.spread ?? 0) - Math.abs(b.homeOdds.spread ?? 0);
      case 'total':
        return (b.overUnder ?? 0) - (a.overUnder ?? 0);
      case 'probability':
        return (
          Math.max(b.homeImpliedProb ?? 0, b.awayImpliedProb ?? 0) -
          Math.max(a.homeImpliedProb ?? 0, a.awayImpliedProb ?? 0)
        );
      default:
        return 0;
    }
  });

  const dateLabel = getDateLabel(selectedDate);
  const gamesSectionTitle = previewActive
    ? OPENING_NIGHT_HEADING
    : dateLabel === 'Today'
      ? "Today's Games"
      : dateLabel === 'Yesterday'
        ? "Yesterday's Games"
        : `Games for ${dateLabel}`;

  const emptyView =
    scoreboardAvailability === 'loading' || previewActive
      ? null
      : todaysGamesEmptyView({
          availability:
            scoreboardAvailability === 'disabled'
              ? 'disabled'
              : scoreboardAvailability === 'error'
                ? 'error'
                : 'ready',
          unfilteredCount: slateGames.length,
          filteredCount: sortedGames.length,
          coverage: scoreboardCoverage,
          selectedDate,
          todayEt,
          dateLabel,
        });

  const scoreboardRefreshing =
    Boolean(scoreboardQuery.isFetching && scoreboardData?.status === 'ready' && !scoreboardQuery.isPending);

  return (
    <main className="max-w-[1800px] mx-auto px-4 sm:px-6 lg:px-8 pb-6">
      <div className="flex flex-col xl:flex-row gap-6">
        <div className="flex-1 min-w-0 pt-8 space-y-6">
          <ExistingUserPrompt />
          <GettingStartedChecklist />
          <FilterBar
            searchValue={searchValue}
            onSearchChange={setSearchValue}
            sortBy={sortBy}
            onSortChange={setSortBy}
            showFavoritesOnly={showFavoritesOnly}
            onFavoritesToggle={() => setShowFavoritesOnly(!showFavoritesOnly)}
            showCloseMatchups={showCloseMatchups}
            onCloseMatchupsToggle={() => setShowCloseMatchups(!showCloseMatchups)}
            selectedDate={selectedDate}
            onDateChange={handleDateChange}
          />

          {unauthorized && (
            <UnauthorizedPanel onRetry={() => void insightsQuery.refetch()} />
          )}

          <div className="xl:hidden">
            <LiveUpdatesBar status={liveUpdatesStatus} data={liveUpdatesQuery.data} onSelectGame={scrollToGame} />
          </div>

          <TrendingPlayerStrip />

          <section>
            <div className="flex items-center justify-between gap-3 mb-4">
              <div>
                <h2 className="type-section-heading text-[#063f46]">{gamesSectionTitle}</h2>
                {slateFreshness ? (
                  <p className="type-secondary" data-slate-freshness>
                    {slateFreshness}
                  </p>
                ) : freshnessPending ? (
                  <SlateFreshnessSkeleton />
                ) : null}
                {previewActive ? (
                  <p className="type-body text-cc-secondary mt-1" data-opening-night-date>
                    {OPENING_NIGHT_DATE_LABEL}
                  </p>
                ) : null}
              </div>
              <span className="type-metadata">
                {scoreboardAvailability === 'loading' || previewPending
                  ? 'Loading...'
                  : scoreboardRefreshing
                    ? 'Updating…'
                    : previewActive && previewState === 'error'
                      ? 'Unavailable'
                      : previewActive
                        ? `${sortedGames.length} games`
                        : todaysGamesCountLabel({
                            shown: sortedGames.length,
                            total: slateGames.length,
                            view: emptyView,
                          })}
              </span>
            </div>
            {previewActive && !previewPending && previewState !== 'error' ? (
              <p className="type-secondary mb-3 text-cc-secondary" data-opening-night-notice>
                {OPENING_NIGHT_SECTION_NOTICE}
              </p>
            ) : null}

            {scoreboardAvailability === 'error' && sortedGames.length > 0 ? (
              <p className="type-secondary mb-3 text-amber-700" data-scoreboard-refresh="failed">
                Showing the last scoreboard update. A refresh failed.
              </p>
            ) : null}

            {scoreboardAvailability === 'loading' || previewPending ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {[...Array(6)].map((_, i) => (
                  <GameCardSkeleton key={i} />
                ))}
              </div>
            ) : previewActive && previewState === 'error' ? (
              <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-8 text-center">
                <p className="type-section-heading text-[#063f46]" data-opening-night-error>
                  {OPENING_NIGHT_ERROR_COPY}
                </p>
              </div>
            ) : previewActive && previewState === 'empty' ? (
              <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-8 text-center">
                <p className="type-section-heading text-[#063f46]" data-opening-night-empty>
                  {OPENING_NIGHT_EMPTY_COPY}
                </p>
              </div>
            ) : sortedGames.length === 0 ? (
              <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-8 text-center">
                <p className="type-section-heading text-[#063f46]" data-slate-empty>
                  {emptyView?.message}
                </p>
                {emptyView?.showResearchLinks ? (
                  <p className="type-body mt-2 text-cc-secondary">
                    You can still research historical props or open a parlay workspace.
                  </p>
                ) : null}
                {emptyView?.showResearchLinks ? (
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                    <Link
                      href="/betting/props-explorer"
                      className="type-interactive inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#075B5C] px-4 text-[#075B5C] hover:bg-[#55ddb1]/20"
                    >
                      Explore Props
                    </Link>
                    <Link
                      href="/parlay-workspace"
                      className="type-interactive inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#DCE9EA] px-4 text-[#063f46] hover:bg-[#f7f9f7]"
                    >
                      Open Workspace
                    </Link>
                  </div>
                ) : null}
                {emptyView?.showClearFilters ? (
                  <button
                    type="button"
                    className="type-interactive mt-4 inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#075B5C] px-4 text-[#075B5C] hover:bg-[#55ddb1]/20"
                    onClick={() => {
                      setSearchValue('');
                      setShowFavoritesOnly(false);
                      setShowCloseMatchups(false);
                    }}
                  >
                    Clear filters
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {sortedGames.map((game, index) => (
                  <div
                    key={game.id}
                    id={`game-${game.id}`}
                    className="slide-up h-full scroll-mt-24"
                    style={{ animationDelay: `${index * 50}ms` }}
                  >
                    <GameCard game={game} researchDate={selectedDate} presentation="scoreboard" />
                  </div>
                ))}
              </div>
            )}
          </section>

          {previewActive ? null : <BetFeed date={selectedDate} />}
        </div>

        <aside className="w-full xl:w-[22rem] shrink-0 xl:pt-8 space-y-6 pb-6">
          {showAiPanel ? (
            <AIInsightPanel
              insights={insights}
              slateSummary={slateSummary}
              slateSummaryLoading={slateSummaryLoading}
              slateSummaryHint={slateSummaryHint}
              slateEntitlementRequired={slateEntitlementRequired}
              briefingEligible={slateBriefingEligible}
            />
          ) : null}
          <div className="hidden xl:block xl:sticky xl:top-16">
            <LiveUpdatesPanel
              status={liveUpdatesStatus}
              data={liveUpdatesQuery.data}
              gameCount={slateGames.length}
              onSelectGame={scrollToGame}
            />
          </div>
        </aside>
      </div>
    </main>
  );
}
