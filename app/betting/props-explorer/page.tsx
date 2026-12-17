'use client';

import { use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { ChevronLeft, ChevronRight, Search, CalendarDays, ListFilter } from 'lucide-react';
import { getTodayET, addDaysET, getDateLabel } from '@/components/betting';
import { formatProjectionGap, projectionGap } from '@/lib/betting/market-probability';
import {
  PropsExplorerPlayerPanel,
  PropsExplorerPlayerSidebarPlaceholder,
  type PropsExplorerSelection,
} from '@/components/betting/PropsExplorerPlayerPanel';
import {
  PropsExplorerMarketPanel,
  type PropsExplorerMarketSelection,
} from '@/components/betting/PropsExplorerMarketPanel';
import { PropsExplorerGameContextPanel } from '@/components/betting/PropsExplorerGameContextPanel';
import { PropsExplorerParlayTray } from '@/components/betting/PropsExplorerParlayTray';
import { PropsExplorerMobileControls } from '@/components/betting/PropsExplorerMobileControls';
import { MyBooksBar } from '@/components/onboarding/MyBooksBar';
import { PropsExplorerPropList } from '@/components/betting/PropsExplorerPropList';
import { PropsExplorerPropDetailSheet } from '@/components/betting/PropsExplorerPropDetailSheet';
import { PropsExplorerDesktopActions } from '@/components/betting/PropsExplorerDesktopActions';
import { PropsExplorerTableSkeleton } from '@/components/betting/PropsExplorerTableSkeleton';
import { SelectedGameFilter } from '@/components/betting/SelectedGameFilter';
import { Skeleton } from '@/components/ui/skeleton';
import { historicalAvailabilityView } from '@/lib/betting/props-explorer-empty';
import { type PropsExplorerArb } from '@/lib/betting/props-explorer-arb';
import {
  MOVEMENT_TITLE,
  movementLabel,
  movementTextClass,
  type PropsExplorerMovement,
} from '@/lib/betting/props-explorer-movement';
import { LATEST_OBSERVED_LINE_LABEL, PREGAME_LINE_LABEL } from '@/lib/betting/props-market-context';
import { clearSelectedGameUpdates } from '@/lib/betting/selected-game-filter';
import {
  EXPLORER_BOOKS,
  EXPLORER_SORT_OPTIONS,
  explorerBookDisplayName,
  playerSearchUpdates,
  PLAYER_SEARCH_COMMIT_MS,
} from '@/lib/betting/props-explorer-filters';
import {
  EXPERIMENTAL_MODEL_HIDE,
  EXPERIMENTAL_MODEL_NOTE,
  EXPERIMENTAL_MODEL_SHOW,
  BEST_PRICE_TITLE,
  priceColumnCopy,
  FAIR_PROBABILITY_TITLE,
  VS_AVERAGE_TITLE,
  bestPriceLabel,
  formatVsAverage,
  vsAverageTextClass,
  type ExplorerBestPrice,
  SAMPLE_TITLE,
  explorerCardPlayerName,
  explorerCardValueLabel,
  explorerEvTextClass,
  explorerSampleLabel,
  explorerValueToneClass,
  formatExplorerOdds,
  formatFairProbability,
} from '@/lib/betting/props-explorer-row-display';
import {
  explorerGamesApiHref,
  gameDetailHref,
  playerResearchHref,
} from '@/lib/betting/research-journey';
import { dashboardReturnHref } from '@/lib/pregame-matchup/href';
import { savedResearchHref } from '@/lib/betting/saved-research';
import type { PropsExplorerOfferInput } from '@/lib/parlay/adapt-props-explorer-offer';
import {
  addResultNotice,
  isOfferSelected,
} from '@/lib/parlay/selection';
import { useParlaySelection } from '@/lib/parlay/use-parlay-selection';
import { completeChecklistItem } from '@/lib/onboarding/progress';
import {
  PLAYER_SEARCH_RESULT_OPENED,
  PLAYER_SEARCH_USED,
  playerSearchResultOpenedProperties,
  playerSearchUsedProperties,
} from '@/lib/product-analytics/discovery-events';
import {
  PROP_ADDED_TO_PARLAY,
  PROP_CONTEXT_OPENED,
  PROP_OPENED,
  propAddedToParlayProperties,
  propContextOpenedProperties,
  propOpenedProperties,
} from '@/lib/product-analytics/props-explorer-events';
import { trackEvent } from '@/lib/product-analytics/track-event';

type ExplorerRow = {
  gameId: number;
  playerId: number;
  playerName: string | null;
  sportsbook: string | null;
  propType: string | null;
  marketType: string | null;
  side: string | null;
  lineValue: number | null;
  oddsAmerican: number | null;
  impliedProbability: number | null;
  fairProbability?: number | null;
  bestPrice?: ExplorerBestPrice | null;
  arb?: PropsExplorerArb | null;
  movement?: PropsExplorerMovement | null;
  sampleGamesUsed?: number | null;
  snapshotAt: string;
  modelProbability: number | null;
  ev: number | null;
  projection: number | null;
  evSelectedTrack: string;
  calibrationVersion: string | null;
  confidenceTier?: 'high' | 'medium' | 'low' | null;
  anchorDeltaAbsTrackB?: number | null;
  marketContext?: 'live' | 'historical';
  lineLabel?: string;
  paperBetAllowed?: boolean;
  sourceTable?: string;
  nbaPlayerId?: string | null;
  awayTeamAbbr?: string | null;
  homeTeamAbbr?: string | null;
};

type ExplorerMeta = {
  totalMatching: number;
  evSelectedTrack: string;
  calibrationVersion: string | null;
  computedAt: string;
  evFetchCap: number | null;
  sort: string;
  dir: string;
  ingestionFrozen?: boolean;
  marketContext?: 'live' | 'historical';
  sourceTable?: string;
  lineLabel?: string;
  dateEt?: string;
  priceScope?: 'selected_books' | 'market';
  unavailableGames?: Array<{ gameId: string; reason: string }>;
  selectedGame?: {
    gameId: string;
    awayAbbr: string | null;
    homeAbbr: string | null;
    found: boolean;
  } | null;
};

type SavedProp = {
  id: string;
  gameId: string;
  playerId: number;
  sportsbook: string | null;
  propType: string | null;
  side: string | null;
  lineValue: number | null;
  snapshotAt: string | null;
};

type PageProps = {
  params?: Promise<Record<string, string | string[]>>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

function formatPct(x: number | null | undefined, digits = 1): string {
  if (x == null || !Number.isFinite(x)) return '—';
  return `${(x * 100).toFixed(digits)}%`;
}

function formatOdds(odds: number | null): string {
  return formatExplorerOdds(odds);
}

function rowToParlayOfferInput(r: ExplorerRow): PropsExplorerOfferInput {
  return {
    playerId: r.playerId,
    playerName: r.playerName,
    gameId: r.gameId,
    propType: r.propType,
    side: r.side,
    lineValue: r.lineValue,
    sportsbook: r.sportsbook,
    oddsAmerican: r.oddsAmerican,
    snapshotAt: r.snapshotAt,
    marketContext: r.marketContext,
    sourceTable: r.sourceTable,
  };
}

export default function PropsExplorerPage(props: PageProps) {
  if (props.params) use(props.params);
  if (props.searchParams) use(props.searchParams);

  const searchParams = useSearchParams();
  const router = useRouter();
  /** Guests can browse; account-only actions (save, paper) send them to sign in or sign up and back. */
  const sendGuestToAccount = useCallback(() => {
    const here = `${window.location.pathname}${window.location.search}`;
    router.push(`/login?notice=account_needed&next=${encodeURIComponent(here)}`);
  }, [router]);

  const date = useMemo(() => {
    const d = searchParams.get('date');
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
    return getTodayET();
  }, [searchParams]);

  const gameId = searchParams.get('game_id') ?? '';
  const playerName = searchParams.get('player_name') ?? '';
  const propType = searchParams.get('prop_type') ?? '';
  const side = searchParams.get('side') ?? 'all';
  const sportsbook = searchParams.get('sportsbook') ?? '';
  const selectedBooks = useMemo(() => new Set(sportsbook.split(',').filter(Boolean)), [sportsbook]);
  const sort = searchParams.get('sort') ?? 'snapshot_at';
  const dir = searchParams.get('dir') === 'asc' ? 'asc' : 'desc';
  const minEv = searchParams.get('min_ev') ?? '';
  const limit = Math.min(
    200,
    Math.max(1, parseInt(searchParams.get('limit') || '100', 10) || 100)
  );
  const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0);

  const [rows, setRows] = useState<ExplorerRow[]>([]);
  const [meta, setMeta] = useState<ExplorerMeta | null>(null);
  // Matches the server: one selected book is compared with the whole market.
  const priceCopy = priceColumnCopy(meta?.priceScope ?? (selectedBooks.size === 1 ? 'market' : 'selected_books'));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [games, setGames] = useState<
    Array<{ id: string; label: string; awayAbbr: string; homeAbbr: string }>
  >([]);
  const [addingPaperKey, setAddingPaperKey] = useState<string | null>(null);
  const [savedPropIdByKey, setSavedPropIdByKey] = useState<Record<string, string>>({});
  const [savingPropKey, setSavingPropKey] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [selectedPlayer, setSelectedPlayer] = useState<PropsExplorerSelection | null>(null);
  const [selectedMarket, setSelectedMarket] = useState<PropsExplorerMarketSelection | null>(null);
  const [isXlViewport, setIsXlViewport] = useState(false);
  const [showAdvancedMetrics, setShowAdvancedMetrics] = useState(false);
  const [parlayNotice, setParlayNotice] = useState<string | null>(null);
  const [detailRow, setDetailRow] = useState<ExplorerRow | null>(null);
  const lastPlayerSearchTracked = useRef<string | null>(null);
  const playerNameRef = useRef(playerName);
  playerNameRef.current = playerName;
  const {
    legs: selectedParlayLegs,
    addExplorerOffer,
    removeLeg: removeParlayLeg,
    clear: clearParlaySelection,
    rememberExplorerReturnHref,
  } = useParlaySelection();

  useEffect(() => {
    completeChecklistItem('explore_prop');
  }, []);

  const marketContext: 'live' | 'historical' =
    meta?.marketContext ?? (date < getTodayET() ? 'historical' : 'live');
  const lineLabel =
    meta?.lineLabel ??
    (gameId.trim()
      ? ''
      : marketContext === 'historical'
        ? 'Historical closing line'
        : 'Current market');
  const gameUnknown = Boolean(gameId.trim() && meta?.selectedGame && meta.selectedGame.found === false);
  const selectedGameLabel = useMemo(() => {
    const id = gameId.trim();
    if (!id) return null;
    const listed = games.find((game) => game.id === id)?.label;
    if (listed) return listed;
    const selected = meta?.selectedGame;
    if (selected?.found && selected.awayAbbr && selected.homeAbbr) {
      return `${selected.awayAbbr} @ ${selected.homeAbbr}`;
    }
    if (selected && selected.found === false) return 'Unknown game';
    return 'Selected game';
  }, [gameId, games, meta?.selectedGame]);

  const filtersActive = Boolean(
    playerName.trim() || propType.trim() || (side && side !== 'all') || sportsbook.trim() || minEv.trim()
  );
  const availability = historicalAvailabilityView({
    marketContext,
    rowCount: rows.length,
    totalMatching: meta?.totalMatching ?? rows.length,
    unavailableGames: meta?.unavailableGames,
    filtersActive,
    dateLabel: getDateLabel(date),
    gameSelected: Boolean(gameId.trim()),
    gameUnknown,
    gameLabel: (id) => {
      const listed = games.find((game) => game.id === id)?.label;
      if (listed) return listed;
      const selected = meta?.selectedGame;
      if (selected?.gameId === id && selected.awayAbbr && selected.homeAbbr) {
        return `${selected.awayAbbr} @ ${selected.homeAbbr}`;
      }
      return `Game ${id}`;
    },
  });

  const effectiveGameId = useMemo(() => {
    const fromFilter = gameId.trim();
    if (fromFilter) return fromFilter;
    if (selectedPlayer?.gameId != null) return String(selectedPlayer.gameId);
    if (selectedMarket?.gameId != null) return String(selectedMarket.gameId);
    return null;
  }, [gameId, selectedPlayer, selectedMarket]);

  useLayoutEffect(() => {
    const mq = window.matchMedia('(min-width: 1280px)');
    const sync = () => setIsXlViewport(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    setSelectedMarket(null);
    setDetailRow(null);
  }, [date, gameId]);

  useEffect(() => {
    const qs = searchParams.toString();
    rememberExplorerReturnHref(qs ? `/betting/props-explorer?${qs}` : '/betting/props-explorer');
  }, [rememberExplorerReturnHref, searchParams]);

  const buildSavedPropKey = useCallback((v: SavedProp | ExplorerRow) => {
    return [
      String(v.gameId),
      String(v.playerId),
      v.sportsbook ?? '',
      v.propType ?? '',
      v.side ?? '',
      v.lineValue ?? '',
      v.snapshotAt ?? '',
    ].join('|');
  }, []);

  const updateParams = useCallback(
    (updates: Record<string, string | null>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [k, v] of Object.entries(updates)) {
        if (v === null || v === '') next.delete(k);
        else next.set(k, v);
      }
      const href = `/betting/props-explorer?${next.toString()}`;
      if (Object.prototype.hasOwnProperty.call(updates, 'game_id')) {
        router.push(href, { scroll: false });
      } else {
        router.replace(href, { scroll: false });
      }
    },
    [router, searchParams]
  );

  const clearGameFilter = useCallback(() => {
    updateParams(clearSelectedGameUpdates());
  }, [updateParams]);

  const updateParamsRef = useRef(updateParams);
  updateParamsRef.current = updateParams;
  const [searchDraft, setSearchDraft] = useState(playerName);
  const searchTimer = useRef<number | null>(null);

  useEffect(() => {
    if (searchTimer.current !== null) return;
    setSearchDraft(playerName);
  }, [playerName]);

  useEffect(() => {
    return () => {
      if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    };
  }, []);

  const schedulePlayerSearch = useCallback((value: string) => {
    setSearchDraft(value);
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => {
      searchTimer.current = null;
      updateParamsRef.current(playerSearchUpdates(value));
    }, PLAYER_SEARCH_COMMIT_MS);
  }, []);

  const clearPlayerSearch = useCallback(() => {
    if (searchTimer.current !== null) {
      window.clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    setSearchDraft('');
    updateParamsRef.current(playerSearchUpdates(''));
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          explorerGamesApiHref({ dateEt: date, todayEt: getTodayET() })
        );
        if (!res.ok) return;
        const data = await res.json();
        const list = (data.games || []).map(
          (g: {
            id: string;
            homeTeam: { abbreviation: string };
            awayTeam: { abbreviation: string };
          }) => ({
            id: g.id,
            label: `${g.awayTeam.abbreviation} @ ${g.homeTeam.abbreviation}`,
            awayAbbr: g.awayTeam.abbreviation,
            homeAbbr: g.homeTeam.abbreviation,
          })
        );
        if (!cancelled) setGames(list);
      } catch {
        if (!cancelled) setGames([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/user/saved-props?limit=200');
        if (res.status === 401) {
          if (!cancelled) setSavedPropIdByKey({});
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        const next: Record<string, string> = {};
        for (const row of data.rows ?? []) {
          const key = buildSavedPropKey(row as SavedProp);
          next[key] = String(row.id);
        }
        if (!cancelled) setSavedPropIdByKey(next);
      } catch {
        if (!cancelled) setSavedPropIdByKey({});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [buildSavedPropKey]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const u = new URL('/api/betting/props-explorer', window.location.origin);
        u.searchParams.set('limit', String(limit));
        u.searchParams.set('offset', String(offset));
        u.searchParams.set('sort', sort);
        u.searchParams.set('dir', dir);
        if (gameId.trim()) u.searchParams.set('game_id', gameId.trim());
        else u.searchParams.set('date', date);
        if (playerName.trim()) u.searchParams.set('player_name', playerName.trim());
        if (propType.trim()) u.searchParams.set('prop_type', propType.trim());
        if (side && side !== 'all') u.searchParams.set('side', side);
        if (sportsbook.trim()) u.searchParams.set('sportsbook', sportsbook.trim());
        if (
          date >= getTodayET() &&
          minEv.trim() !== '' &&
          !Number.isNaN(parseFloat(minEv))
        ) {
          u.searchParams.set('min_ev', minEv.trim());
        }
        const res = await fetch(u.toString());
        if (!res.ok) throw new Error('Failed to load props');
        const data = await res.json();
        if (!cancelled) {
          const frozen = Boolean(data.meta?.ingestionFrozen);
          const hasExplicitDate = Boolean(searchParams.get('date'));
          const noFiltersApplied =
            !gameId.trim() &&
            !playerName.trim() &&
            !propType.trim() &&
            side === 'all' &&
            !sportsbook.trim() &&
            minEv.trim() === '';
          // Live mode only: if default "today" has no props yet, fall back once to yesterday.
          if (
            !frozen &&
            Array.isArray(data.rows) &&
            data.rows.length === 0 &&
            !hasExplicitDate &&
            noFiltersApplied
          ) {
            updateParams({ date: addDaysET(date, -1), offset: '0' });
            return;
          }
          const nextRows = data.rows ?? [];
          setRows(nextRows);
          setMeta(data.meta ?? null);
          const searchedName = playerName.trim();
          if (searchedName.length < 2) {
            lastPlayerSearchTracked.current = null;
          } else {
            const resultCount = nextRows.length;
            window.setTimeout(() => {
              if (playerNameRef.current.trim() !== searchedName) return;
              if (lastPlayerSearchTracked.current === searchedName) return;
              lastPlayerSearchTracked.current = searchedName;
              trackEvent(
                PLAYER_SEARCH_USED,
                playerSearchUsedProperties('props_explorer', resultCount)
              );
            }, 500);
          }
        }
      } catch (e) {
        if (!cancelled) {
          setRows([]);
          setMeta(null);
          setError(e instanceof Error ? e.message : 'Error');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date, gameId, playerName, propType, side, sportsbook, sort, dir, minEv, limit, offset, searchParams, updateParams]);

  const selectClass =
    'type-interactive rounded-lg border border-[#DCE9EA] bg-white text-[#063f46] py-1.5 px-2 min-w-0 focus:outline-none focus:ring-1 focus:ring-[#55ddb1] focus:border-[#075B5C]';
  const inputClass =
    'type-interactive rounded-lg border border-[#DCE9EA] bg-white text-[#063f46] py-1.5 px-2 w-full min-w-0 placeholder:text-[#4a6366] focus:outline-none focus:ring-1 focus:ring-[#55ddb1] focus:border-[#075B5C]';

  const evSortActive = ['ev', 'ev_track_a', 'ev_track_b'].includes(sort);
  const canPrev = offset > 0;
  const canNext = rows.length === limit;

  const addToPaper = useCallback(
    async (r: ExplorerRow) => {
      if (r.paperBetAllowed === false || r.marketContext === 'historical') {
        setError('Paper bets cannot be placed on completed historical games');
        return;
      }
      const key = `${r.gameId}-${r.playerId}-${r.propType}-${r.side}-${r.lineValue}-${r.sportsbook}-${r.oddsAmerican}`;
      setAddingPaperKey(key);
      setError(null);
      try {
        const res = await fetch('/api/betting/paper-bets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            gameId: r.gameId,
            playerId: r.playerId,
            playerName: r.playerName,
            sportsbook: r.sportsbook,
            propType: r.propType,
            marketType: r.marketType,
            side: r.side,
            lineValue: r.lineValue,
            oddsAmerican: r.oddsAmerican,
            impliedProbability: r.impliedProbability,
            ev: r.ev,
            confidenceTier: r.confidenceTier ?? null,
            calibrationVersion: r.calibrationVersion,
            decisionSnapshotAt: r.snapshotAt,
            modelProbability: r.modelProbability,
            projection: r.projection,
            evSelectedTrack: r.evSelectedTrack,
          }),
        });
        if (res.status === 401) {
          sendGuestToAccount();
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || data.error || 'Failed to add paper bet');
        router.push('/betting/paper?tab=open');
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not add to paper');
      } finally {
        setAddingPaperKey(null);
      }
    },
    [router, sendGuestToAccount]
  );

  const toggleSavedProp = useCallback(
    async (r: ExplorerRow) => {
      const key = buildSavedPropKey(r);
      setSavingPropKey(key);
      setError(null);
      setSaveNotice(null);
      try {
        const existingId = savedPropIdByKey[key];
        if (existingId) {
          const res = await fetch(`/api/user/saved-props?id=${encodeURIComponent(existingId)}`, {
            method: 'DELETE',
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.message || data.error || 'Failed to remove saved prop');
          setSavedPropIdByKey((prev) => {
            const copy = { ...prev };
            delete copy[key];
            return copy;
          });
          setSaveNotice('Removed from saved research');
          return;
        }

        const res = await fetch('/api/user/saved-props', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            gameId: r.gameId,
            playerId: r.playerId,
            playerName: r.playerName,
            sportsbook: r.sportsbook,
            propType: r.propType,
            marketType: r.marketType,
            side: r.side,
            lineValue: r.lineValue,
            oddsAmerican: r.oddsAmerican,
            impliedProbability: r.impliedProbability,
            snapshotAt: r.snapshotAt,
            marketContext: r.marketContext,
            dateEt: date,
          }),
        });
        if (res.status === 401) {
          sendGuestToAccount();
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || data.error || 'Failed to save prop');
        const savedId = data?.savedProp?.id;
        if (savedId) {
          setSavedPropIdByKey((prev) => ({ ...prev, [key]: String(savedId) }));
        }
        setSaveNotice('Saved for research');
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not save prop');
      } finally {
        setSavingPropKey(null);
      }
    },
    [buildSavedPropKey, savedPropIdByKey, date, sendGuestToAccount]
  );

  const addToParlay = useCallback((r: ExplorerRow) => {
    const game = games.find((g) => g.id === String(r.gameId));
    const awayAbbr = r.awayTeamAbbr ?? game?.awayAbbr ?? null;
    const homeAbbr = r.homeTeamAbbr ?? game?.homeAbbr ?? null;
    const gameLabel =
      game?.label ??
      (awayAbbr && homeAbbr ? `${awayAbbr} @ ${homeAbbr}` : null);
    const result = addExplorerOffer(rowToParlayOfferInput(r), {
      gameLabel,
      nbaPlayerId: r.nbaPlayerId ?? null,
      awayAbbr,
      homeAbbr,
    });
    setParlayNotice(addResultNotice(result));
    completeChecklistItem('parlay_leg_added');
    if (result.status === 'added') {
      trackEvent(PROP_ADDED_TO_PARLAY, propAddedToParlayProperties(r.propType));
    }
  }, [addExplorerOffer, games]);

  const openPlayerContext = useCallback((r: ExplorerRow) => {
    if (playerName.trim().length >= 2) {
      trackEvent(PLAYER_SEARCH_RESULT_OPENED, playerSearchResultOpenedProperties('props_explorer'));
    }
    trackEvent(PROP_CONTEXT_OPENED, propContextOpenedProperties(r.propType));
    setDetailRow(null);
    setSelectedPlayer({
      playerId: r.playerId,
      playerName: r.playerName,
      propType: r.propType,
      side: r.side,
      lineValue: r.lineValue,
      gameId: r.gameId,
    });
  }, [playerName]);

  const openCompare = useCallback((r: ExplorerRow) => {
    completeChecklistItem('compare_opened');
    trackEvent(PROP_OPENED, propOpenedProperties(r.propType));
    setDetailRow(null);
    setSelectedMarket({
      gameId: r.gameId,
      playerId: r.playerId,
      playerName: r.playerName,
      propType: r.propType,
      side: r.side,
      lineValue: r.lineValue,
      sportsbook: r.sportsbook,
      oddsAmerican: r.oddsAmerican,
      snapshotAt: r.snapshotAt,
    });
  }, []);

  const profileHrefFor = useCallback((r: ExplorerRow) => {
    return playerResearchHref({
      playerId: r.playerId,
      date,
      gameId: r.gameId,
      propType: r.propType,
      side: r.side,
      sportsbook: r.sportsbook,
      lineValue: r.lineValue,
    });
  }, [date]);

  const clearParlay = useCallback(() => {
    clearParlaySelection();
    setParlayNotice(null);
  }, [clearParlaySelection]);

  return (
    <main
      className={`max-w-[1800px] mx-auto px-4 sm:px-6 lg:px-8 pt-3 lg:pt-8 ${
        selectedParlayLegs.length > 0
          ? 'pb-[calc(8.5rem+env(safe-area-inset-bottom))] lg:pb-28'
          : 'pb-[calc(2.5rem+env(safe-area-inset-bottom))] lg:pb-12'
      }`}
    >
      <div className="mb-2 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between lg:mb-6">
        <div>
          <h1 className="text-4xl font-black tracking-tight sm:text-5xl">
            <span className="text-[#55ddb1]">Props</span> <span className="text-[#063f46]">Explorer</span>
          </h1>
          {lineLabel ? (
          <p
            className={`type-body mt-1 text-cc-secondary ${
              lineLabel === PREGAME_LINE_LABEL || lineLabel === LATEST_OBSERVED_LINE_LABEL ? '' : 'hidden lg:block'
            }`}
          >
            {lineLabel === PREGAME_LINE_LABEL
              ? 'Stored pregame lines. Not a live betting board. The time on each row is when that price was observed.'
              : lineLabel === LATEST_OBSERVED_LINE_LABEL
                ? 'Latest stored observation for this game. This is not a guarantee the price is still offered.'
                : marketContext === 'historical'
                  ? 'Last pre-tip closing lines for this date. Not a live sportsbook board. Estimated EV is not computed for historical dates.'
                  : 'Simple mode grades Good/Fair/Bad from estimated EV (market-anchored). That is not the same as the projection gap.'}
          </p>
          ) : null}
          {lineLabel ? (
          <p className="type-badge mt-1.5 hidden items-center rounded-full border border-[#DCE9EA] bg-[#F8FBFA] px-2 py-0.5 text-[#063f46] lg:inline-flex">
            {lineLabel}
          </p>
          ) : null}
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            <Link href={dashboardReturnHref(date)} className="type-interactive text-[#075B5C] hover:underline">
              Dashboard
            </Link>
            {gameId.trim() ? (
              <Link href={gameDetailHref(gameId.trim())} className="type-interactive text-[#075B5C] hover:underline">
                Back to game
              </Link>
            ) : null}
          </p>
          {selectedGameLabel ? (
            <div className="mt-3 hidden lg:block">
              <SelectedGameFilter matchup={selectedGameLabel} date={date} onClear={clearGameFilter} />
            </div>
          ) : null}
        </div>
        {showAdvancedMetrics && meta ? (
          <div className="max-w-sm text-right">
            <p className="type-metadata font-mono">
              {meta.calibrationVersion} · {new Date(meta.computedAt).toLocaleString()}
            </p>
            <p className="type-metadata mt-1 text-[#8a4b08]">{EXPERIMENTAL_MODEL_NOTE}</p>
          </div>
        ) : null}
      </div>

      <MyBooksBar
        sportsbook={sportsbook}
        onApply={(ids) => updateParams({ sportsbook: ids && ids.length > 0 ? ids.join(',') : null, offset: '0' })}
      />

      <PropsExplorerMobileControls
        searchDraft={searchDraft}
        onSearchChange={schedulePlayerSearch}
        onSearchClear={clearPlayerSearch}
        date={date}
        gameId={gameId}
        games={games}
        propType={propType}
        side={side}
        minEv={minEv}
        sportsbook={sportsbook}
        sort={sort}
        dir={dir}
        marketContext={marketContext}
        lineLabel={lineLabel}
        selectedGameLabel={selectedGameLabel}
        onClearGame={clearGameFilter}
        showAdvancedMetrics={showAdvancedMetrics}
        onToggleAdvanced={() => setShowAdvancedMetrics((prev) => !prev)}
        onUpdate={updateParams}
        resultLabel={
          loading && rows.length === 0
            ? 'Loading props'
            : loading
              ? 'Refreshing…'
              : availability.kind === 'unavailable'
                ? availability.countLabel
                : meta != null
                  ? `${meta.totalMatching.toLocaleString()} props`
                  : `${rows.length} props`
        }
        canPrev={canPrev}
        canNext={canNext}
        pagingDisabled={loading}
        onPrev={() => updateParams({ offset: String(Math.max(0, offset - limit)) })}
        onNext={() => updateParams({ offset: String(offset + limit) })}
      />

      <div className="hidden lg:block bg-white border border-[#DCE9EA] rounded-2xl shadow-sm w-full mb-6 overflow-hidden">
        {/* Context Row */}
        <div className="bg-[#F8FBFA] p-3 sm:px-4 border-b border-[#DCE9EA] flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-1 shrink-0 bg-white p-1 rounded-lg border border-[#DCE9EA]">
            <button
              type="button"
              onClick={() => updateParams({ date: addDaysET(date, -1), offset: '0' })}
              className="p-1.5 rounded-md hover:bg-[#f7f9f7] text-[#4a6366] hover:text-[#063f46] transition-colors"
              aria-label="Previous day"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-1.5 px-2">
              <CalendarDays className="w-3.5 h-3.5 text-[#4a6366]" />
              <span className="type-interactive min-w-[80px] text-center text-[#063f46]">
                {getDateLabel(date)}
              </span>
            </div>
            <button
              type="button"
              onClick={() => updateParams({ date: addDaysET(date, 1), offset: '0' })}
              className="p-1.5 rounded-md hover:bg-[#f7f9f7] text-[#4a6366] hover:text-[#063f46] transition-colors"
              aria-label="Next day"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <div className="w-px h-4 bg-[#DCE9EA] mx-1" />
            <button
              type="button"
              onClick={() => updateParams({ date: getTodayET(), offset: '0' })}
              className="type-interactive rounded px-2 py-1 text-cc-secondary transition-colors hover:bg-[#f7f9f7] hover:text-[#063f46]"
            >
              Today
            </button>
          </div>

          <select
            className={`${selectClass} min-w-[200px]`}
            aria-label="Game"
            value={gameId}
            onChange={(e) => updateParams({ game_id: e.target.value || null, offset: '0' })}
          >
            <option value="">All games ({date})</option>
            {games.map((g) => (
              <option key={g.id} value={g.id}>
                {g.label}
              </option>
            ))}
            {gameId.trim() && !games.some((g) => g.id === gameId.trim()) ? (
              <option value={gameId.trim()}>{selectedGameLabel ?? 'Selected game'}</option>
            ) : null}
          </select>
        </div>

        {/* Main Filters Grid */}
        <div className="p-3 sm:p-4 space-y-4" data-coachmark="props-discover">
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-3">
            <div className="relative col-span-2 md:col-span-1">
              <div className="absolute inset-y-0 left-0 pl-2.5 flex items-center pointer-events-none">
                <Search className="h-3.5 w-3.5 text-cc-secondary" />
              </div>
              <input
                className={`${inputClass} pl-8`}
                placeholder="Player Name"
                value={searchDraft}
                onChange={(e) => schedulePlayerSearch(e.target.value)}
                aria-label="Player Name"
              />
            </div>

            <select
              className={selectClass}
              value={propType}
              onChange={(e) => updateParams({ prop_type: e.target.value || null, offset: '0' })}
              aria-label="Prop type"
            >
              <option value="">All props</option>
              <option value="points">Points</option>
              <option value="rebounds">Rebounds</option>
              <option value="assists">Assists</option>
              <option value="threes">Threes</option>
              <option value="points_assists">Pts + Ast</option>
              <option value="points_rebounds">Pts + Reb</option>
              <option value="rebounds_assists">Reb + Ast</option>
              <option value="points_rebounds_assists">PRA</option>
              <option value="steals">Steals</option>
              <option value="blocks">Blocks</option>
              <option value="turnovers">Turnovers</option>
            </select>

            <select
              className={selectClass}
              value={side}
              onChange={(e) => updateParams({ side: e.target.value === 'all' ? null : e.target.value, offset: '0' })}
              aria-label="Side"
            >
              <option value="all">All sides</option>
              <option value="over">Over</option>
              <option value="under">Under</option>
            </select>

            {showAdvancedMetrics || minEv.trim() !== '' ? (
            <div className="relative col-span-1">
              <input
                className={`${inputClass} pl-8`}
                placeholder="0.0%"
                value={minEv}
                onChange={(e) => updateParams({ min_ev: e.target.value || null, offset: '0' })}
                aria-label="Minimum EV"
                disabled={marketContext === 'historical'}
                title={
                  lineLabel === PREGAME_LINE_LABEL
                    ? 'EV is not computed for stored pregame lines'
                    : marketContext === 'historical'
                      ? 'EV filters do not apply to historical closing lines'
                      : undefined
                }
              />
              <div className="absolute inset-y-0 left-0 pl-2.5 flex items-center pointer-events-none">
                <span className="type-interactive text-cc-secondary">EV+</span>
              </div>
            </div>
            ) : null}

            <div className="col-span-2 md:col-span-4 lg:col-span-1 flex items-center gap-2">
              <select
                className={`${selectClass} flex-1`}
                value={sort}
                onChange={(e) => updateParams({ sort: e.target.value, offset: '0' })}
                aria-label="Sort by"
              >
                {EXPLORER_SORT_OPTIONS.filter((o) =>
                  marketContext === 'historical'
                    ? o.value === 'snapshot_at' || o.value === 'odds_american'
                    : true
                ).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.value === 'snapshot_at' && lineLabel === PREGAME_LINE_LABEL
                      ? 'Observed'
                      : o.value === 'snapshot_at' && marketContext === 'historical'
                        ? 'Closing time'
                        : o.label}
                  </option>
                ))}
              </select>
              <select
                className={`${selectClass} w-20 shrink-0`}
                value={dir}
                onChange={(e) => updateParams({ dir: e.target.value, offset: '0' })}
                aria-label="Sort direction"
              >
                <option value="desc">Desc</option>
                <option value="asc">Asc</option>
              </select>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-3 pt-3 border-t border-[#DCE9EA]">
            <div className="type-secondary flex shrink-0 items-center gap-1.5">
              <ListFilter className="w-3.5 h-3.5" />
              <span>Sportsbooks:</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5" aria-label="Sportsbooks">
              {EXPLORER_BOOKS.map((book) => {
                const active = selectedBooks.has(book.id);
                return (
                  <button
                    key={book.id}
                    type="button"
                    onClick={() => {
                      const next = new Set(selectedBooks);
                      if (active) next.delete(book.id);
                      else next.add(book.id);
                      const val = Array.from(next).join(',');
                      updateParams({ sportsbook: val || null, offset: '0' });
                    }}
                    className={`type-interactive rounded-full border px-2.5 py-1 transition-all duration-200 ${
                      active 
                        ? 'bg-[#55ddb1] border-[#55ddb1] text-[#063f46]' 
                        : 'bg-white border-[#DCE9EA] text-[#4a6366] hover:bg-[#f7f9f7] hover:text-[#063f46]'
                    }`}
                  >
                    {book.label}
                  </button>
                );
              })}
            </div>
          </div>

          {evSortActive && meta?.evFetchCap != null && (
            <p className="type-body pt-1 text-amber-800">
              EV sorts scan up to {meta.evFetchCap} freshest rows, then sort — global order is approximate
              for very large slates.
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-col xl:flex-row xl:items-start gap-4">
        <div className="flex-1 min-w-0">
      {error && (
        <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-4 border-l-4 border-l-red-500 mb-4">
          <p className="type-body text-red-700">{error}</p>
        </div>
      )}
      {saveNotice && (
        <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-3 border-l-4 border-l-[#20B95A] mb-4">
          <p className="type-body text-[#075B5C]">
            {saveNotice}
            {saveNotice.startsWith('Saved') ? (
              <>
                {' '}
                <Link href={savedResearchHref()} className="underline hover:text-[#063f46]">
                  View saved
                </Link>
              </>
            ) : null}
          </p>
        </div>
      )}
      {parlayNotice && (
        <div
          className={`bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-3 mb-4 border-l-4 ${
            parlayNotice === 'Already added' ||
            parlayNotice.startsWith('Added') ||
            parlayNotice.includes('legs selected')
              ? 'border-l-[#20B95A]'
              : 'border-l-amber-500'
          }`}
          role="status"
        >
          <p className="type-body text-[#075B5C]">{parlayNotice}</p>
        </div>
      )}

      <div className="mb-1 hidden items-center justify-between gap-2 lg:mb-2 lg:flex">
        <span className="type-metadata flex min-h-[1.125rem] items-center gap-2">
          {loading && rows.length === 0 ? (
            <>
              <Skeleton className="h-3.5 w-24" />
              <Skeleton className="h-3.5 w-36 sm:w-44" />
            </>
          ) : (
            <>
              {loading ? 'Refreshing…' : availability.kind === 'unavailable' ? availability.countLabel : meta != null ? `${meta.totalMatching.toLocaleString()} props` : `${rows.length} props`}
            </>
          )}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowAdvancedMetrics((prev) => !prev)}
            className="type-interactive hidden rounded-lg border border-[#DCE9EA] bg-white px-2.5 py-1 text-cc-secondary hover:bg-[#f7f9f7] hover:text-[#063f46] lg:inline-flex"
            aria-pressed={showAdvancedMetrics}
          >
            {showAdvancedMetrics ? EXPERIMENTAL_MODEL_HIDE : EXPERIMENTAL_MODEL_SHOW}
          </button>
          <button
            type="button"
            disabled={!canPrev || loading}
            onClick={() => updateParams({ offset: String(Math.max(0, offset - limit)) })}
            className="type-interactive rounded-lg border border-[#DCE9EA] bg-white px-2 py-1 text-[#063f46] hover:bg-[#f7f9f7] disabled:opacity-40"
          >
            Prev
          </button>
          <button
            type="button"
            disabled={!canNext || loading}
            onClick={() => updateParams({ offset: String(offset + limit) })}
            className="type-interactive rounded-lg border border-[#DCE9EA] bg-white px-2 py-1 text-[#063f46] hover:bg-[#f7f9f7] disabled:opacity-40"
          >
            Next
          </button>
        </div>
      </div>

      {availability.notice ? (
        <div className="mb-3 rounded-2xl border border-[#DCE9EA] bg-white p-3" role="status">
          <p className="type-body text-[#063f46]">{availability.notice.title}</p>
          <ul className="mt-2 space-y-1">
            {availability.notice.games.map((game) => (
              <li key={game.gameId} className="type-metadata text-[#4a6366]">
                {game.label}: {game.text}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {loading ? (
        <PropsExplorerTableSkeleton />
      ) : (
      <>
      <div className="lg:hidden min-w-0">
        {rows.length === 0 || gameUnknown ? (
          <div className="py-8 text-center">
            <div className="space-y-2 px-2">
              <p className="type-body text-[#063f46]">{availability.kind === 'rows' ? '' : availability.title}</p>
              <p className="type-metadata">{availability.kind === 'rows' ? '' : availability.detail}</p>
              <p className="type-interactive flex flex-wrap justify-center gap-4">
                <Link href={dashboardReturnHref(date)} className="text-[#075B5C]">
                  Dashboard
                </Link>
                {gameId.trim() ? (
                  <Link href={gameDetailHref(gameId.trim())} className="text-[#075B5C]">
                    Back to game
                  </Link>
                ) : null}
              </p>
            </div>
          </div>
        ) : (
          <PropsExplorerPropList
            rows={rows}
            getRowKey={(r, idx) =>
              `${r.gameId}-${r.playerId}-${r.propType}-${r.side}-${r.lineValue}-${r.sportsbook}-${r.oddsAmerican}-${idx}`
            }
            isOnParlay={(r) => isOfferSelected(selectedParlayLegs, rowToParlayOfferInput(r))}
            onOpen={(r) => setDetailRow(r)}
            onParlay={(r) => addToParlay(r)}
          />
        )}
      </div>
      <div className="hidden lg:block bg-white border border-[#DCE9EA] rounded-2xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto max-h-[calc(100vh-16rem)] overflow-y-auto">
          <table className="w-full text-left">
            <thead className="type-metadata sticky top-0 z-10 border-b border-[#DCE9EA] bg-[#F8FBFA]">
              <tr className="text-[#4a6366]">
                <th className="py-2 px-2 font-medium">Player</th>
                <th className="py-2 px-2 font-medium">Prop</th>
                <th className="py-2 px-2 font-medium">Side</th>
                <th className="py-2 px-2 font-medium text-right">Line</th>
                <th className="py-2 px-2 font-medium">Book</th>
                <th className="py-2 px-2 font-medium text-right">Odds</th>
                <th className="py-2 px-2 font-medium" title={priceCopy.bestTitle}>
                  Best price
                </th>
                <th className="py-2 px-2 font-medium text-right" title={priceCopy.vsTitle}>
                  {priceCopy.vsHeader}
                </th>
                <th className="py-2 px-2 font-medium text-right" title={FAIR_PROBABILITY_TITLE}>
                  Fair P
                </th>
                <th className="py-2 px-2 font-medium text-right" title={SAMPLE_TITLE}>
                  Sample
                </th>
                {showAdvancedMetrics ? (
                  <>
                    <th className="py-2 px-2 font-medium" title={EXPERIMENTAL_MODEL_NOTE}>
                      Model value
                    </th>
                    <th
                      className="py-2 px-2 font-medium text-right"
                      title="Estimated win probability after calibration and market anchoring — not an independent model edge"
                    >
                      Est. P
                    </th>
                    <th className="py-2 px-2 font-medium text-right" title="Estimated EV after market anchoring">
                      Est. EV
                    </th>
                    <th className="py-2 px-2 font-medium text-right" title="Court Context statistical projection">
                      Proj
                    </th>
                    <th className="py-2 px-2 font-medium text-right" title="Projection minus market line">
                      Gap
                    </th>
                  </>
                ) : null}
                <th className="py-2 px-2 font-medium">
                  {lineLabel === PREGAME_LINE_LABEL || lineLabel === LATEST_OBSERVED_LINE_LABEL
                    ? 'Observed'
                    : marketContext === 'historical'
                      ? 'Closed'
                      : 'Updated'}
                </th>
                <th className="py-2 px-2 text-right font-medium w-[168px]">Actions</th>
              </tr>
            </thead>
            <tbody className="type-table-data text-[#063f46]">
              {rows.length === 0 || gameUnknown ? (
                <tr>
                  <td colSpan={showAdvancedMetrics ? 17 : 12} className="py-8 text-center text-[#4a6366]">
                    <div className="space-y-2 px-4">
                      <p className="type-body text-[#063f46]">{availability.kind === 'rows' ? '' : availability.title}</p>
                      <p className="type-secondary">{availability.kind === 'rows' ? '' : availability.detail}</p>
                      <p className="type-interactive flex flex-wrap justify-center gap-4">
                        <Link href={dashboardReturnHref(date)} className="text-[#075B5C] hover:underline">
                          Dashboard
                        </Link>
                        {gameId.trim() ? (
                          <Link
                            href={gameDetailHref(gameId.trim())}
                            className="text-[#075B5C] hover:underline"
                          >
                            Back to game
                          </Link>
                        ) : null}
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                rows.map((r, idx) => {
                  const paperKey = `${r.gameId}-${r.playerId}-${r.propType}-${r.side}-${r.lineValue}-${r.sportsbook}-${r.oddsAmerican}`;
                  const saveKey = buildSavedPropKey(r);
                  const isSaved = Boolean(savedPropIdByKey[saveKey]);
                  const parlayOffer = rowToParlayOfferInput(r);
                  const isOnParlay = isOfferSelected(selectedParlayLegs, parlayOffer);
                  return (
                  <tr
                    key={`${r.gameId}-${r.playerId}-${r.propType}-${r.side}-${r.lineValue}-${r.sportsbook}-${r.oddsAmerican}-${idx}`}
                    className={`cursor-pointer border-b border-[#DCE9EA] ${
                      selectedPlayer?.playerId === r.playerId ? 'bg-[#e7f8ef]' : 'hover:bg-[#F8FBFA]'
                    }`}
                    onClick={() => (isXlViewport ? openPlayerContext(r) : setDetailRow(r))}
                  >
                    <td className="py-1.5 px-2">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          openPlayerContext(r);
                        }}
                        className="type-table-data block max-w-[12.5rem] truncate text-left text-[#075B5C] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[#55ddb1]"
                        title={explorerCardPlayerName(r.playerName, r.playerId)}
                        aria-label={`Show stats for ${explorerCardPlayerName(r.playerName, r.playerId)}`}
                      >
                        {explorerCardPlayerName(r.playerName, r.playerId)}
                      </button>
                    </td>
                    <td className="py-1.5 px-2 text-[#063f46] capitalize">
                      {(r.propType ?? '—').replace(/_/g, ' ')}
                    </td>
                    <td className="py-1.5 px-2 capitalize text-[#063f46]">{r.side ?? '—'}</td>
                    <td className="whitespace-nowrap py-1.5 px-2 text-right font-mono text-[#063f46]">
                      {r.lineValue ?? '—'}
                    </td>
                    <td className="type-metadata max-w-[100px] truncate py-1.5 px-2">
                      {explorerBookDisplayName(r.sportsbook)}
                    </td>
                    <td className="type-table-data whitespace-nowrap py-1.5 px-2 text-right tabular-nums text-[#075B5C]">
                      {formatOdds(r.oddsAmerican)}
                      {movementLabel(r.movement) ? (
                        <span
                          className={`type-metadata block font-normal ${movementTextClass(r.movement)}`}
                          title={MOVEMENT_TITLE}
                        >
                          {movementLabel(r.movement)}
                        </span>
                      ) : null}
                    </td>
                    <td
                      className={`type-metadata whitespace-nowrap py-1.5 px-2 ${r.bestPrice?.isBest && r.bestPrice.bookCount > 1 ? 'font-medium text-[#178A45]' : ''}`}
                      title={priceCopy.bestTitle}
                    >
                      {bestPriceLabel(r.bestPrice, explorerBookDisplayName)}
                    </td>
                    <td
                      className={`whitespace-nowrap py-1.5 px-2 text-right font-mono ${vsAverageTextClass(r.bestPrice?.vsAverage)}`}
                      title={priceCopy.vsTitle}
                    >
                      {formatVsAverage(r.bestPrice?.vsAverage)}
                    </td>
                    <td
                      className="py-1.5 px-2 text-right font-mono text-[#063f46]"
                      title={
                        r.impliedProbability != null && Number.isFinite(r.impliedProbability)
                          ? `With bookmaker margin: ${formatPct(r.impliedProbability)}`
                          : undefined
                      }
                    >
                      {formatFairProbability(r.fairProbability)}
                    </td>
                    <td className="whitespace-nowrap py-1.5 px-2 text-right font-mono text-[#4a6366]" title={SAMPLE_TITLE}>
                      {explorerSampleLabel(r.sampleGamesUsed)}
                    </td>
                    {showAdvancedMetrics ? (
                      <>
                        <td className="py-1.5 px-2">
                          <span
                            className={`type-badge inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 ${explorerValueToneClass(r.marketContext === 'historical' ? null : r.ev)}`}
                            title={
                              r.marketContext === 'historical'
                                ? 'Historical closing line — estimated EV is not computed'
                                : r.ev != null && Number.isFinite(r.ev)
                                  ? `Estimated EV (market-anchored): ${(r.ev * 100).toFixed(1)}%`
                                  : 'No estimated EV available'
                            }
                          >
                            {explorerCardValueLabel(r.ev, r.marketContext)}
                          </span>
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono">
                          {formatPct(r.modelProbability)}
                        </td>
                        <td className={`py-1.5 px-2 text-right font-mono ${explorerEvTextClass(r.ev)}`}>
                          {formatPct(r.ev)}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono text-[#063f46]">
                          {r.projection != null && Number.isFinite(r.projection)
                            ? r.projection.toFixed(1)
                            : '—'}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono text-[#063f46]">
                          {(() => {
                            const gap = projectionGap(r.projection, r.lineValue);
                            return gap != null ? formatProjectionGap(gap) : '—';
                          })()}
                        </td>
                      </>
                    ) : null}
                    <td className="type-metadata whitespace-nowrap py-1.5 px-2" title={new Date(r.snapshotAt).toLocaleString()}>
                      {new Date(r.snapshotAt).toLocaleString()}
                    </td>
                    <td className="py-1 px-1">
                      <PropsExplorerDesktopActions
                        isSaved={isSaved}
                        isSaving={savingPropKey === saveKey}
                        saveBusy={savingPropKey !== null}
                        isOnParlay={isOnParlay}
                        isAddingPaper={addingPaperKey === paperKey}
                        paperDisabled={
                          addingPaperKey !== null ||
                          r.paperBetAllowed === false ||
                          r.marketContext === 'historical'
                        }
                        profileHref={profileHrefFor(r)}
                        onSave={() => toggleSavedProp(r)}
                        onParlay={() => addToParlay(r)}
                        onCompare={() => openCompare(r)}
                        onPaper={() => addToPaper(r)}
                        onPlayerContext={() => openPlayerContext(r)}
                      />
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
      </>
      )}
        </div>

        <aside className="hidden xl:flex xl:flex-col gap-3 w-full xl:w-96 shrink-0 xl:sticky xl:top-16 xl:self-start xl:max-h-[calc(100vh-5rem)]">
          <PropsExplorerGameContextPanel gameId={effectiveGameId} />
          <div className="flex-1 min-h-0 flex flex-col min-h-[12rem] gap-3">
            {selectedMarket && isXlViewport ? (
              <PropsExplorerMarketPanel
                variant="sidebar"
                selection={selectedMarket}
                dateEt={date}
                onClose={() => setSelectedMarket(null)}
              />
            ) : null}
            {selectedPlayer && isXlViewport ? (
              <PropsExplorerPlayerPanel
                variant="sidebar"
                selection={selectedPlayer}
                researchDate={date}
                onClose={() => setSelectedPlayer(null)}
              />
            ) : null}
            {!selectedPlayer && !selectedMarket ? <PropsExplorerPlayerSidebarPlaceholder /> : null}
          </div>
        </aside>
      </div>

      {selectedPlayer && !isXlViewport ? (
        <PropsExplorerPlayerPanel
          variant="drawer"
          selection={selectedPlayer}
          researchDate={date}
          onClose={() => setSelectedPlayer(null)}
        />
      ) : null}
      {selectedMarket && !isXlViewport ? (
        <PropsExplorerMarketPanel
          variant="drawer"
          selection={selectedMarket}
          dateEt={date}
          onClose={() => setSelectedMarket(null)}
        />
      ) : null}
      <PropsExplorerPropDetailSheet
        row={detailRow}
        profileHref={detailRow ? profileHrefFor(detailRow) : '/betting/players'}
        isSaved={detailRow ? Boolean(savedPropIdByKey[buildSavedPropKey(detailRow)]) : false}
        isSaving={detailRow ? savingPropKey === buildSavedPropKey(detailRow) : false}
        saveBusy={savingPropKey !== null}
        isOnParlay={detailRow ? isOfferSelected(selectedParlayLegs, rowToParlayOfferInput(detailRow)) : false}
        isAddingPaper={
          detailRow
            ? addingPaperKey ===
              `${detailRow.gameId}-${detailRow.playerId}-${detailRow.propType}-${detailRow.side}-${detailRow.lineValue}-${detailRow.sportsbook}-${detailRow.oddsAmerican}`
            : false
        }
        paperBusy={addingPaperKey !== null}
        showAdvanced={showAdvancedMetrics}
        onClose={() => setDetailRow(null)}
        onSave={() => {
          if (detailRow) toggleSavedProp(detailRow);
        }}
        onCompare={() => {
          if (detailRow) openCompare(detailRow);
        }}
        onPaper={() => {
          if (detailRow) addToPaper(detailRow);
        }}
        onParlay={() => {
          if (detailRow) addToParlay(detailRow);
        }}
        onPlayerContext={() => {
          if (detailRow) openPlayerContext(detailRow);
        }}
      />
      <PropsExplorerParlayTray
        legs={selectedParlayLegs}
        onRemove={removeParlayLeg}
        onClear={clearParlay}
      />
    </main>
  );
}
