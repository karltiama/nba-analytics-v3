'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { TrendingUp, Flame, ChevronLeft, ChevronRight } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { TeamLogo } from '@/components/nba/TeamLogo';
import {
  isTrendingStripUnauthorized,
  useTrendingStrip,
  type TrendingStripPlayerDto,
} from '@/lib/betting/use-trending-strip';

type TrendingStat = 'pts' | 'reb' | 'ast' | '3pm' | 'pra';

type StripPlayer = TrendingStripPlayerDto;

const STAT_TABS: { key: TrendingStat; label: string }[] = [
  { key: 'pts', label: 'PTS' },
  { key: 'reb', label: 'REB' },
  { key: 'ast', label: 'AST' },
  { key: '3pm', label: '3PM' },
  { key: 'pra', label: 'PRA' },
];

const STAT_LABELS: Record<TrendingStat, string> = {
  pts: 'PTS',
  reb: 'REB',
  ast: 'AST',
  '3pm': '3PM',
  pra: 'PRA',
};

/** "2026-11-02" → "Nov 2"; adds the year when it is not the current one. Null for anything else. */
function formatThrough(ymd: string | null): string | null {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const date = new Date(`${ymd}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  const sameYear = date.getUTCFullYear() === new Date().getFullYear();
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  });
}

function nbaHeadshotUrl(nbaId: string) {
  return `https://cdn.nba.com/headshots/nba/latest/1040x760/${nbaId}.png`;
}

function playerInitials(name: string) {
  return name
    .split(' ')
    .filter(Boolean)
    .map((n) => n[0])
    .join('')
    .slice(0, 2);
}

function PlayerHeadshot({ nbaId, name }: { nbaId: string | null; name: string }) {
  const [failed, setFailed] = useState(false);
  // Fixed shell dimensions reserve space before/after image load (CLS).
  const shell = 'relative w-[72px] h-[88px] rounded-2xl overflow-hidden bg-[#E8F0F1] shrink-0';
  if (!nbaId || failed) {
    return (
      <div className={`${shell} flex items-center justify-center`} aria-hidden>
        <span className="text-sm font-bold text-cc-secondary">{playerInitials(name)}</span>
      </div>
    );
  }
  return (
    <div className={shell}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={nbaHeadshotUrl(nbaId)}
        alt=""
        width={72}
        height={88}
        className="absolute inset-0 h-full w-full object-cover object-[center_22%]"
        onError={() => setFailed(true)}
      />
    </div>
  );
}

function getBadge(player: StripPlayer, stat: TrendingStat): { label: string; color: string } | null {
  const score = player.trend_score;
  const t = player.trends;

  // Season-wide L5 vs season average — not a tonight-slate "HOT" claim.
  if (player.season_avg > 0 && score / player.season_avg >= 0.20) {
    return { label: 'L5 trend', color: '#ff6b35' };
  }

  // Secondary badges for other stats trending up alongside the primary
  const secondaryThreshold = 1.5;
  if (stat !== 'pra' && t.pra >= secondaryThreshold * 3) {
    return { label: 'PRA\u2191', color: '#bf5af2' };
  }
  if (stat !== 'ast' && t.ast >= secondaryThreshold) {
    return { label: 'AST\u2191', color: '#00d4ff' };
  }
  if (stat !== 'pts' && t.pts >= secondaryThreshold * 2) {
    return { label: 'PTS\u2191', color: '#39ff14' };
  }

  return null;
}

function TrendingCard({
  player,
  rank,
  stat,
}: {
  player: StripPlayer;
  rank: number;
  stat: TrendingStat;
}) {
  const diff = player.trend_score;
  const badge = getBadge(player, stat);

  return (
    <Link
      href={`/betting/players/${player.player_id}`}
      className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-3.5 w-max shrink-0
                 hover:border-[#075B5C]/30
                 transition-all duration-200 cursor-pointer group
                 snap-start"
    >
      <div className="flex gap-2.5">
        <span className="type-metadata pt-1 font-mono leading-none select-none shrink-0">
          #{rank}
        </span>
        <PlayerHeadshot nbaId={player.nba_player_id ?? null} name={player.full_name} />
        <div className="flex flex-col justify-between py-0.5 shrink-0 min-w-[160px]">
          <div>
            <div className="flex items-center gap-1.5">
              <p className="type-card-data whitespace-nowrap text-[#063f46] group-hover:text-[#075B5C] transition-colors">
                {player.full_name}
              </p>
              {badge && (
                <span
                  className="type-badge shrink-0 rounded-full px-1.5 py-0.5 leading-none"
                  style={{ backgroundColor: `${badge.color}20`, color: badge.color }}
                >
                  {badge.label}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 mt-0.5">
              <TeamLogo team={player.team_abbr} size="xs" decorative />
              <span className="type-secondary">{player.team_abbr}</span>
              {player.next_opponent_abbr && (
                <>
                  <span className="text-[#DCE9EA]" aria-hidden>·</span>
                  <span className="type-metadata">vs {player.next_opponent_abbr}</span>
                </>
              )}
            </div>
          </div>
          <div className="flex items-end justify-between gap-8 mt-2 whitespace-nowrap">
            <div>
              <span className="type-metadata">{STAT_LABELS[stat]} L5</span>
              <p className="text-lg font-bold text-[#063f46] font-mono leading-none mt-0.5">
                {player.l5_avg.toFixed(1)}
              </p>
            </div>
            <div className="text-right">
              <span className="type-metadata">vs szn</span>
              <div className="flex items-center gap-1 justify-end mt-0.5">
                <TrendingUp className="w-3 h-3 text-[#20B95A]" />
                <span className="type-card-data font-mono leading-none text-[#20B95A]">
                  +{diff.toFixed(1)}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Link>
  );
}

function StripSkeleton() {
  return (
    <div className="flex gap-3 overflow-hidden" aria-hidden role="presentation">
      {Array.from({ length: 8 }).map((_, i) => (
        <div
          key={i}
          className="w-max shrink-0 rounded-2xl border border-[#DCE9EA] bg-white p-3.5 shadow-sm"
        >
          <div className="flex gap-2.5">
            <Skeleton className="mt-1 h-2.5 w-4 shrink-0 bg-[#DCE9EA]" />
            <Skeleton className="h-[88px] w-[72px] shrink-0 rounded-2xl bg-[#E8F0F1]" />
            <div className="flex min-w-[160px] flex-col justify-between py-0.5">
              <div className="space-y-1.5">
                <Skeleton className="h-3.5 w-36 bg-[#E8F0F1]" />
                <Skeleton className="h-2.5 w-16 bg-[#E8F0F1]" />
              </div>
              <div className="flex items-end justify-between gap-8">
                <Skeleton className="h-8 w-12 bg-[#E8F0F1]" />
                <Skeleton className="h-8 w-14 bg-[#E8F0F1]" />
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

export function TrendingPlayerStrip() {
  const [stat, setStat] = useState<TrendingStat>('pts');
  const query = useTrendingStrip(stat, 15);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  // Never paint keepPreviousData under an incompatible stat/season/date key.
  const dataMatchesStat = query.data?.stat === stat && !query.isPlaceholderData;
  const players = dataMatchesStat ? (query.data?.players ?? []) : [];
  const through = dataMatchesStat ? (query.data?.through ?? null) : null;
  const stale = dataMatchesStat ? query.data?.stale === true : false;
  const unauthorized = isTrendingStripUnauthorized(query.error);
  const showSkeleton =
    query.isPending || query.isPlaceholderData || (!dataMatchesStat && query.isFetching);
  const showRefreshing = Boolean(dataMatchesStat && query.isFetching && !query.isPending);
  const refreshFailed = Boolean(dataMatchesStat && query.isError && query.data && !unauthorized);

  const updateScrollButtons = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollButtons();
    el.addEventListener('scroll', updateScrollButtons, { passive: true });
    const ro = new ResizeObserver(updateScrollButtons);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', updateScrollButtons);
      ro.disconnect();
    };
  }, [players, updateScrollButtons]);

  const throughLabel = formatThrough(through);

  const scroll = (dir: 'left' | 'right') => {
    const el = scrollRef.current;
    if (!el) return;
    const amount = el.clientWidth * 0.6;
    el.scrollBy({ left: dir === 'left' ? -amount : amount, behavior: 'smooth' });
  };

  return (
    <section className="min-w-0" data-trending-strip>
      {/* Header row */}
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2 flex-wrap">
          <Flame className="w-4 h-4 text-amber-600" />
          <h2 className="type-section-heading text-[#063f46]">Recent form</h2>
          <span className="type-badge rounded-full bg-amber-50 px-2 py-0.5 leading-none text-amber-700">
            L5 vs SZN
          </span>
          {!showSkeleton && !stale && throughLabel && (
            <span className="type-metadata" data-trending-through={through ?? undefined}>
              Through {throughLabel}
            </span>
          )}
          {showRefreshing ? (
            <span className="type-metadata" data-trending-refresh="pending" aria-live="polite">
              Updating…
            </span>
          ) : null}
          {refreshFailed ? (
            <span className="type-metadata text-amber-700" data-trending-refresh="failed" role="status">
              Refresh failed · showing last result
            </span>
          ) : null}
        </div>

        {/* Scroll arrows (visible on hover of the section) */}
        <div className="flex items-center gap-1">
          <button
            onClick={() => scroll('left')}
            disabled={!canScrollLeft}
            className="w-6 h-6 rounded-md flex items-center justify-center
                       bg-white border border-[#DCE9EA] hover:bg-[#f7f9f7] disabled:opacity-0
                       transition-all duration-150"
            aria-label="Scroll left"
          >
            <ChevronLeft className="w-3.5 h-3.5 text-[#4a6366]" />
          </button>
          <button
            onClick={() => scroll('right')}
            disabled={!canScrollRight}
            className="w-6 h-6 rounded-md flex items-center justify-center
                       bg-white border border-[#DCE9EA] hover:bg-[#f7f9f7] disabled:opacity-0
                       transition-all duration-150"
            aria-label="Scroll right"
          >
            <ChevronRight className="w-3.5 h-3.5 text-[#4a6366]" />
          </button>
        </div>
      </div>

      {/* Stat filter tabs (hidden while stale: every stat would show the same message) */}
      <div className={`mb-3 flex items-center gap-1 overflow-x-auto ${!showSkeleton && stale ? 'hidden' : ''}`}>
        {STAT_TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setStat(t.key)}
            className={`type-interactive shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 transition-all duration-150
              ${
                stat === t.key
                  ? 'border border-[#DCE9EA] bg-[#F8FBFA] text-[#063F46]'
                  : 'text-cc-secondary hover:bg-[#f7f9f7] hover:text-[#063f46]'
              }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Cards strip */}
      {showSkeleton ? (
        <StripSkeleton />
      ) : unauthorized ? (
        <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-6 text-center">
          <p className="type-body text-cc-secondary">Sign in to view recent form.</p>
        </div>
      ) : stale ? (
        <div
          className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-6 text-center"
          data-trending-state="stale"
        >
          <p className="type-body text-[#063f46]">Recent form returns once this season&apos;s box scores load.</p>
          <p className="type-metadata mt-1">
            {throughLabel ? `Latest stored games are from ${throughLabel}.` : 'No games are stored for this season yet.'}
          </p>
        </div>
      ) : query.isError && !query.data ? (
        <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-6 text-center">
          <p className="type-body text-[#063f46]">Recent form could not load.</p>
          <button
            type="button"
            className="type-interactive mt-3 inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#075B5C] px-4 text-[#075B5C]"
            onClick={() => void query.refetch()}
          >
            Try again
          </button>
        </div>
      ) : players.length === 0 ? (
        <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm p-6 text-center">
          <p className="type-body text-cc-secondary">No trending players found for {STAT_LABELS[stat]}</p>
        </div>
      ) : (
        <div className="relative">
          {/* Fade edges */}
          {canScrollLeft && (
            <div className="absolute left-0 top-0 bottom-0 w-8 z-10 pointer-events-none bg-linear-to-r from-[#f7f9f7] to-transparent" />
          )}
          {canScrollRight && (
            <div className="absolute right-0 top-0 bottom-0 w-8 z-10 pointer-events-none bg-linear-to-l from-[#f7f9f7] to-transparent" />
          )}

          <div
            ref={scrollRef}
            className="flex gap-3 overflow-x-auto scrollbar-hide snap-x snap-mandatory pb-1"
          >
            {players.map((player, idx) => (
              <TrendingCard key={player.player_id} player={player} rank={idx + 1} stat={stat} />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
