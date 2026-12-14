'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronRight, X } from 'lucide-react';
import {
  formatUpdateTime,
  isNewUpdate,
  type LiveUpdate,
  type LiveUpdateKind,
  type LiveUpdateTone,
  type LiveUpdatesResponse,
} from '@/lib/dashboard/live-updates';

export type LiveUpdatesStatus = 'loading' | 'error' | 'ready';

type Filter = 'all' | LiveUpdateKind;

const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'injury', label: 'Injuries' },
  { key: 'line', label: 'Lines' },
];

const TONE_CLASS: Record<LiveUpdateTone, string> = {
  out: 'bg-[#fde8e6] text-[#a32116]',
  doubtful: 'bg-[#ffe9d6] text-[#8a3a00]',
  questionable: 'bg-[#fff4d6] text-[#7a5200]',
  available: 'bg-[#e3f6ec] text-[#0b5d3b]',
  line: 'bg-[#e7f0fc] text-[#1d4f91]',
};

const EMPTY_COPY: Record<Filter, string> = {
  all: 'No injury or line changes since midnight ET.',
  injury: 'No rotation injury changes since midnight ET.',
  line: 'No line moves since midnight ET.',
};

function kindLabel(kind: LiveUpdateKind): string {
  return kind === 'injury' ? 'Injury' : 'Line move';
}

function asOfNow(data: LiveUpdatesResponse | undefined): Date {
  const at = data ? new Date(data.asOf) : null;
  return at && !Number.isNaN(at.getTime()) ? at : new Date(0);
}

function BenchToggle({ hidden, showAll, onToggle }: { hidden: number; showAll: boolean; onToggle: () => void }) {
  if (hidden === 0) return null;
  return (
    <div className="border-t border-[#eef3f3] px-4 py-3">
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={showAll}
        className="type-interactive min-h-[36px] text-[#075B5C] underline-offset-2 hover:underline"
        data-live-updates-bench-toggle
      >
        {showAll
          ? 'Show rotation players only'
          : `Show all players (${hidden} more from outside the rotation)`}
      </button>
    </div>
  );
}

function UpdateList({
  updates,
  now,
  filter,
  showAll,
  onToggleShowAll,
  onSelectGame,
}: {
  updates: LiveUpdate[];
  now: Date;
  filter: Filter;
  showAll: boolean;
  onToggleShowAll: () => void;
  onSelectGame: (gameId: string) => void;
}) {
  const byKind = filter === 'all' ? updates : updates.filter((update) => update.kind === filter);
  const shown = showAll ? byKind : byKind.filter((update) => update.rotation);
  const hidden = byKind.length - byKind.filter((update) => update.rotation).length;
  if (shown.length === 0) {
    return (
      <>
        <p className="type-secondary px-4 py-6">{EMPTY_COPY[filter]}</p>
        <BenchToggle hidden={hidden} showAll={showAll} onToggle={onToggleShowAll} />
      </>
    );
  }
  return (
    <>
      <ol className="divide-y divide-[#eef3f3]" data-live-updates-list>
        {shown.map((update) => {
          const fresh = isNewUpdate(update, now);
          return (
            <li key={update.id}>
              <button
                type="button"
                onClick={() => onSelectGame(update.gameId)}
                className={`grid w-full grid-cols-[60px_minmax(0,1fr)] gap-2 px-4 py-3 text-left hover:bg-[#f7f9f7] focus-visible:outline-2 focus-visible:outline-[#55ddb1] ${
                  fresh ? 'bg-[#f6fcf9]' : ''
                }`}
                data-live-update={update.kind}
              >
                <span className="type-metadata whitespace-nowrap pt-0.5">{formatUpdateTime(update.at)}</span>
                <span className="flex min-w-0 flex-col gap-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className={`type-badge rounded-md px-1.5 py-0.5 ${TONE_CLASS[update.tone]}`}>
                      {kindLabel(update.kind)}
                    </span>
                    <span className="type-metadata">{update.gameLabel}</span>
                    {fresh ? <span className="type-badge text-[#063f46]">New</span> : null}
                  </span>
                  <span className="type-card-data text-[#0f2427]">{update.title}</span>
                  {update.detail ? <span className="type-secondary">{update.detail}</span> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      <BenchToggle hidden={hidden} showAll={showAll} onToggle={onToggleShowAll} />
    </>
  );
}

function FilterChips({ filter, onChange }: { filter: Filter; onChange: (next: Filter) => void }) {
  return (
    <div role="group" aria-label="Filter updates" className="flex gap-1.5">
      {FILTERS.map(({ key, label }) => {
        const on = filter === key;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(key)}
            className={`type-interactive min-h-[36px] rounded-full border px-3 ${
              on ? 'border-[#063f46] bg-[#063f46] text-white' : 'border-[#DCE9EA] bg-white text-[#063f46] hover:bg-[#f7f9f7]'
            }`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function Body({
  status,
  data,
  filter,
  showAll,
  onToggleShowAll,
  onSelectGame,
}: {
  status: LiveUpdatesStatus;
  data: LiveUpdatesResponse | undefined;
  filter: Filter;
  showAll: boolean;
  onToggleShowAll: () => void;
  onSelectGame: (gameId: string) => void;
}) {
  if (status === 'loading' && !data) {
    return (
      <div className="space-y-3 px-4 py-4" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-12 animate-pulse rounded-lg bg-[#eef3f3]" />
        ))}
      </div>
    );
  }
  if (!data) {
    return <p className="type-secondary px-4 py-6">Updates are unavailable right now. Retrying automatically.</p>;
  }
  return (
    <UpdateList
      updates={data.updates}
      now={asOfNow(data)}
      filter={filter}
      showAll={showAll}
      onToggleShowAll={onToggleShowAll}
      onSelectGame={onSelectGame}
    />
  );
}

function checkedLabel(data: LiveUpdatesResponse | undefined): string | null {
  if (!data) return null;
  const clock = formatUpdateTime(data.asOf);
  return clock ? `Checked ${clock}` : null;
}

/** Desktop column. */
export function LiveUpdatesPanel({
  status,
  data,
  gameCount,
  onSelectGame,
}: {
  status: LiveUpdatesStatus;
  data: LiveUpdatesResponse | undefined;
  gameCount: number;
  onSelectGame: (gameId: string) => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [showAll, setShowAll] = useState(false);
  const checked = checkedLabel(data);
  return (
    <section
      aria-labelledby="live-updates-heading"
      className="overflow-hidden rounded-2xl border border-[#DCE9EA] bg-white shadow-sm"
      data-live-updates="panel"
    >
      <div className="space-y-3 border-b border-[#eef3f3] px-4 pb-3 pt-4">
        <div className="flex items-center justify-between gap-2">
          <h2 id="live-updates-heading" className="type-section-heading flex items-center gap-2 text-[#063f46]">
            <span className="inline-block h-2 w-2 rounded-full bg-[#d93a2b]" aria-hidden="true" />
            Live updates
          </h2>
          {checked ? <span className="type-metadata">{checked}</span> : null}
        </div>
        <p className="type-metadata">
          Injury changes and DraftKings line moves for {gameCount === 1 ? "tonight's game" : `tonight's ${gameCount} games`} since midnight ET
        </p>
        <FilterChips filter={filter} onChange={setFilter} />
      </div>
      <div className="max-h-[calc(100vh-14rem)] overflow-y-auto">
        <Body
          status={status}
          data={data}
          filter={filter}
          showAll={showAll}
          onToggleShowAll={() => setShowAll((value) => !value)}
          onSelectGame={onSelectGame}
        />
      </div>
    </section>
  );
}

/** Mobile and tablet: one-line bar that opens a bottom sheet. */
export function LiveUpdatesBar({
  status,
  data,
  onSelectGame,
}: {
  status: LiveUpdatesStatus;
  data: LiveUpdatesResponse | undefined;
  onSelectGame: (gameId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [showAll, setShowAll] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [open]);

  const updates = data?.updates ?? [];
  const rotationUpdates = updates.filter((update) => update.rotation);
  if (status !== 'ready' || rotationUpdates.length === 0) return null;

  const now = asOfNow(data);
  const freshCount = rotationUpdates.filter((update) => isNewUpdate(update, now)).length;
  const headline =
    freshCount > 0
      ? `${freshCount} new ${freshCount === 1 ? 'update' : 'updates'}`
      : `${rotationUpdates.length} ${rotationUpdates.length === 1 ? 'update' : 'updates'} today`;

  const select = (gameId: string) => {
    setOpen(false);
    onSelectGame(gameId);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="flex min-h-[56px] w-full items-center gap-3 rounded-2xl border border-[#075B5C] bg-[#063f46] px-4 py-2.5 text-left text-white"
        data-live-updates="bar"
      >
        <span className="h-2 w-2 flex-none rounded-full bg-[#ff6b5c]" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="type-interactive">{headline}</span>
          <span className="truncate text-sm text-[#b9d6d3]">{rotationUpdates[0].title}</span>
        </span>
        <span className="type-interactive flex items-center text-[#55ddb1]">
          View
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </span>
      </button>

      {open ? (
        <div className="fixed inset-0 z-50 xl:hidden">
          <button
            type="button"
            aria-label="Close updates"
            tabIndex={-1}
            className="absolute inset-0 bg-[#061e22]/45"
            onClick={() => setOpen(false)}
          />
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="live-updates-sheet-heading"
            className="absolute inset-x-0 bottom-0 flex max-h-[85vh] flex-col rounded-t-2xl bg-white"
          >
            <div className="space-y-3 border-b border-[#eef3f3] px-4 pb-3 pt-3">
              <div className="mx-auto h-1 w-10 rounded bg-[#DCE9EA]" aria-hidden="true" />
              <div className="flex items-center justify-between">
                <h2 id="live-updates-sheet-heading" className="type-section-heading text-[#063f46]">
                  Live updates
                </h2>
                <button
                  ref={closeRef}
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label="Close updates"
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-[#f2f6f6] text-[#063f46]"
                >
                  <X className="h-5 w-5" aria-hidden="true" />
                </button>
              </div>
              {checkedLabel(data) ? <p className="type-metadata">{checkedLabel(data)}</p> : null}
              <FilterChips filter={filter} onChange={setFilter} />
            </div>
            <div className="overflow-y-auto pb-[env(safe-area-inset-bottom)]">
              <UpdateList
                updates={updates}
                now={now}
                filter={filter}
                showAll={showAll}
                onToggleShowAll={() => setShowAll((value) => !value)}
                onSelectGame={select}
              />
            </div>
          </section>
        </div>
      ) : null}
    </>
  );
}
