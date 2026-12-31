'use client';

import { Skeleton } from '@/components/ui/skeleton';

/** One placeholder bar. Wrap it in a box with the real text's line height so nothing moves when text arrives. */
function Bar({ className = '' }: { className?: string }) {
  return <Skeleton className={`bg-[#E3EDED] motion-reduce:animate-none ${className}`} />;
}

/** A bar centred in a line of text of the given height class. */
function Line({ height, className }: { height: 'h-4' | 'h-5' | 'h-6'; className: string }) {
  return (
    <div className={`flex items-center ${height}`}>
      <Bar className={className} />
    </div>
  );
}

/** The "Lines … · Injuries …" line under the Today's Games heading. */
export function SlateFreshnessSkeleton() {
  return <Line height="h-5" className="h-3 w-64" />;
}

export function RestNoteSkeleton() {
  return <Line height="h-5" className="h-3 w-24" />;
}

export function LastFiveSkeleton() {
  return <Line height="h-4" className="h-2.5 w-14" />;
}

/** Headline and two lines of detail. Sits inside the green story box. */
export function StoryTextSkeleton() {
  return (
    <div data-story-skeleton>
      <Line height="h-6" className="h-4 w-3/5 bg-[#CBE5DC]" />
      <div className="mt-1">
        <Line height="h-5" className="h-3 w-full bg-[#CBE5DC]" />
        <Line height="h-5" className="h-3 w-3/4 bg-[#CBE5DC]" />
      </div>
    </div>
  );
}

/** Spread, total and moneyline cells. Sits inside the three-column market grid. */
export function MarketCellsSkeleton() {
  return (
    <>
      {[0, 1, 2].map((i) => (
        <div key={i} className="min-w-0 px-2 py-2 sm:px-2.5" data-market-skeleton>
          <Line height="h-4" className="h-2.5 w-10" />
          <Line height="h-5" className="h-3 w-4/5" />
          <Line height="h-5" className="h-3 w-4/5" />
        </div>
      ))}
    </>
  );
}

/** Two rank rows, then who is out: the two sections under the prices. */
export function StoryDetailsSkeleton() {
  return (
    <>
      <div className="mx-4 mt-3.5 space-y-2 sm:mx-5">
        <Line height="h-5" className="h-3 w-32" />
        {[0, 1].map((i) => (
          <div key={i}>
            <div className="flex justify-between">
              <Line height="h-5" className="h-3 w-24" />
              <Line height="h-5" className="h-3 w-24" />
            </div>
            <div className="mt-1 grid grid-cols-2 gap-1">
              <Bar className="h-1.5 rounded-full" />
              <Bar className="h-1.5 rounded-full" />
            </div>
          </div>
        ))}
      </div>
      <div className="mx-4 mt-3.5 min-h-28 sm:mx-5">
        <div className="mb-1">
          <Line height="h-5" className="h-3 w-44" />
        </div>
        <div className="grid grid-cols-2 gap-4">
          {[0, 1].map((side) => (
            <div key={side} className="space-y-1">
              {[0, 1, 2].map((row) => (
                <div key={row} className="flex h-5 items-center gap-1.5">
                  <Bar className="h-5 w-8 shrink-0" />
                  <Bar className="h-3 flex-1" />
                  <Bar className="h-3 w-7 shrink-0" />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

/** The one folded line a compact card shows in place of those sections. */
export function StoryDetailsLineSkeleton() {
  return (
    <div className="mx-4 mt-2 flex h-11 items-center sm:mx-5">
      <Bar className="h-3 w-44" />
    </div>
  );
}

/** A whole pregame card, shown before the slate itself has loaded. Same shape as PregameStoryBody. */
export function GameCardSkeleton({ compact = false }: { compact?: boolean }) {
  return (
    <div
      className="flex h-full flex-col overflow-hidden rounded-2xl border border-[#DCE9EA] bg-white shadow-sm"
      data-game-card-skeleton
      aria-hidden
    >
      <div className="flex items-center justify-between gap-2 border-b border-[#DCE9EA] px-5 py-2 sm:px-6">
        <Line height="h-5" className="h-3 w-32" />
        <RestNoteSkeleton />
      </div>
      <div className="grid grid-cols-2 items-center gap-2 px-4 pb-2.5 pt-3 sm:px-5">
        {[false, true].map((right) => (
          <div key={String(right)} className={`flex items-center gap-2 ${right ? 'flex-row-reverse' : ''}`}>
            <Bar className="h-12 w-12 shrink-0 rounded-lg" />
            <div className={right ? 'flex flex-col items-end' : ''}>
              <Line height="h-6" className="h-4 w-16" />
              <Line height="h-5" className="h-3 w-10" />
              <LastFiveSkeleton />
            </div>
          </div>
        ))}
      </div>
      <div className={`mx-4 rounded-xl bg-[#E8F6F1] px-3 py-2.5 sm:mx-5 ${compact ? 'min-h-[84px]' : 'min-h-[112px]'}`}>
        <StoryTextSkeleton />
      </div>
      <div className="mx-4 mt-3 grid grid-cols-[1fr_0.8fr_1.35fr] divide-x divide-[#DCE9EA] rounded-xl border border-[#DCE9EA] sm:mx-5">
        <MarketCellsSkeleton />
      </div>
      {compact ? <StoryDetailsLineSkeleton /> : <StoryDetailsSkeleton />}
      <div className="mt-auto grid grid-cols-2 gap-2 px-4 pb-4 pt-4 sm:px-5">
        <Bar className="h-[46px] rounded-xl bg-[#CFE0E0]" />
        <Bar className="h-[46px] rounded-xl" />
      </div>
    </div>
  );
}

/**
 * Player Card Skeleton
 */
export function PlayerCardSkeleton() {
  return (
    <div className="glass-card rounded-xl overflow-hidden">
      {/* Header */}
      <div className="p-4 flex items-start gap-3">
        {/* Avatar */}
        <div className="relative">
          <Skeleton className="w-14 h-14 rounded-xl" />
          <Skeleton className="absolute -bottom-1 -right-1 w-6 h-6 rounded-md" />
        </div>

        {/* Info */}
        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-1.5">
              <Skeleton className="w-32 h-4" />
              <Skeleton className="w-24 h-3" />
            </div>
            <Skeleton className="w-12 h-4" />
          </div>

          {/* Sparklines */}
          <div className="flex items-center gap-3 mt-2">
            <div className="flex items-center gap-1.5">
              <Skeleton className="w-6 h-3" />
              <Skeleton className="w-12 h-5" />
            </div>
            <div className="flex items-center gap-1.5">
              <Skeleton className="w-6 h-3" />
              <Skeleton className="w-12 h-5" />
            </div>
            <div className="flex items-center gap-1.5">
              <Skeleton className="w-6 h-3" />
              <Skeleton className="w-12 h-5" />
            </div>
          </div>
        </div>
      </div>

      {/* Props */}
      <div className="px-4 pb-3 space-y-2">
        <Skeleton className="w-full h-12 rounded-lg" />
        <Skeleton className="w-full h-12 rounded-lg" />
      </div>

      {/* Why Section */}
      <div className="border-t border-white/5 px-4 py-2.5">
        <Skeleton className="w-28 h-4" />
      </div>
    </div>
  );
}

/**
 * AI Insight Panel Skeleton
 */
export function AIInsightPanelSkeleton() {
  return (
    <div className="bg-white border border-[#DCE9EA] rounded-2xl shadow-sm overflow-hidden h-full flex flex-col">
      {/* Header */}
      <div className="px-4 py-3 border-b border-[#DCE9EA] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Skeleton className="w-7 h-7 rounded-lg" />
          <div className="space-y-1">
            <Skeleton className="w-20 h-4" />
            <Skeleton className="w-16 h-2" />
          </div>
        </div>
        <Skeleton className="w-12 h-4" />
      </div>

      {/* Insights List */}
      <div className="flex-1 p-3 space-y-2">
        {[...Array(5)].map((_, i) => (
          <div key={i} className="p-3 rounded-lg bg-[#F8FBFA] border border-[#DCE9EA]">
            <div className="flex items-start gap-3">
              <Skeleton className="w-8 h-8 rounded-lg shrink-0" />
              <div className="flex-1 space-y-2">
                <Skeleton className="w-3/4 h-4" />
                <Skeleton className="w-full h-3" />
                <Skeleton className="w-2/3 h-3" />
                <Skeleton className="w-16 h-2 mt-1" />
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Footer */}
      <div className="px-4 py-2.5 border-t border-[#DCE9EA] bg-[#F8FBFA]">
        <Skeleton className="w-48 h-3 mx-auto" />
      </div>
    </div>
  );
}

