'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { safeInternalPath } from '@/lib/auth/safe-next';
import { SKIP_DESTINATION, WELCOME_PATH, type WelcomeMode } from '@/lib/onboarding/contract';
import { isBettingCountry, isValidSubdivision } from '@/lib/onboarding/regions';
import { booksWithOdds, normalizeBookIds } from '@/lib/onboarding/sportsbooks';
import { markOnboardingComplete } from '@/lib/onboarding/storage';
import { trackEvent } from '@/lib/product-analytics/track-event';
import { RegionFields, type RegionValue } from '@/components/onboarding/RegionFields';
import { BookPicker } from '@/components/onboarding/BookPicker';

/** One optional screen. Region only orders the book list, so it sits above the books. */
const COPY = {
  title: 'Which books do you have accounts with?',
  body: 'Optional. Pick the books you use and Props Explorer shows the best price among them. You can change this anytime in your profile.',
  regionLabel: 'Where do you usually bet?',
};

type SettingsResponse = {
  settings?: {
    bettingCountry?: string | null;
    bettingRegion?: string | null;
    sportsbooks?: string[] | null;
  };
};

export function WelcomeClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const mode: WelcomeMode = searchParams.get('mode') === 'books' ? 'books' : 'full';
  const rawNext = searchParams.get('next');
  const next = rawNext ? safeInternalPath(rawNext, SKIP_DESTINATION) : null;

  const [loaded, setLoaded] = useState(false);
  const [region, setRegion] = useState<RegionValue>({ country: null, region: null });
  const [books, setBooks] = useState<string[]>([]);
  /** Books saved before; a save keeps them (even when the user clears them all). */
  const [booksAnswered, setBooksAnswered] = useState(false);
  const booksTouched = booksAnswered || books.length > 0;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    trackEvent('onboarding_started', { surface: 'onboarding', welcome_mode: mode });
  }, [mode]);

  // Prefill from saved settings so editing from Props Explorer starts where the user left off.
  useEffect(() => {
    const ac = new AbortController();
    fetch('/api/user/settings', { credentials: 'include', cache: 'no-store', signal: ac.signal })
      .then(async (res) => {
        if (res.status === 401) {
          router.replace(`/login?next=${encodeURIComponent(`${WELCOME_PATH}?${searchParams.toString()}`)}`);
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as SettingsResponse;
        const s = data.settings;
        const country = isBettingCountry(s?.bettingCountry) ? s.bettingCountry : null;
        const savedRegion = isValidSubdivision(country, s?.bettingRegion) ? (s?.bettingRegion ?? null) : null;
        setRegion({ country, region: savedRegion });
        if (Array.isArray(s?.sportsbooks)) {
          setBooks(normalizeBookIds(s.sportsbooks));
          setBooksAnswered(true);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!ac.signal.aborted) setLoaded(true);
      });
    return () => ac.abort();
    // Load once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const regionPayload = useCallback(() => {
    if (!region.country) return {};
    return { bettingCountry: region.country, bettingRegion: region.region };
  }, [region]);

  const analytics = useCallback(
    () => ({
      welcome_mode: mode,
      betting_country: region.country ?? 'none',
      book_count: booksTouched ? books.length : 0,
      books_with_odds_count: booksTouched ? booksWithOdds(books).length : 0,
    }),
    [books, booksTouched, mode, region.country]
  );

  const finish = useCallback(
    async (skipped: boolean) => {
      setSaving(true);
      setError(null);
      try {
        if (mode === 'books') {
          if (!skipped) {
            const res = await fetch('/api/user/settings', {
              method: 'PUT',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...regionPayload(), ...(booksTouched ? { sportsbooks: books } : {}) }),
            });
            if (!res.ok) throw new Error('save_failed');
            trackEvent('onboarding_completed', { surface: 'onboarding', ...analytics() });
          }
          router.replace(next ?? '/betting/props-explorer');
          return;
        }

        const res = await fetch('/api/user/onboarding', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            skipped
              ? { skipped: true }
              : {
                  skipped: false,
                  ...regionPayload(),
                  ...(booksTouched ? { sportsbooks: books } : {}),
                }
          ),
        });
        if (!res.ok) throw new Error('save_failed');
        markOnboardingComplete({ skipped, primaryIntent: null, guidanceLevel: null });
        trackEvent(skipped ? 'onboarding_skipped' : 'onboarding_completed', {
          surface: 'onboarding',
          primary_intent: skipped ? 'skipped' : 'none',
          ...analytics(),
        });
        // Back to where they were (e.g. a /tonight story they signed up from).
        router.replace(next ?? SKIP_DESTINATION);
      } catch {
        setError("We couldn't save that. Check your connection and try again.");
        setSaving(false);
      }
    },
    [analytics, books, booksTouched, mode, next, regionPayload, router]
  );

  const save = () => void finish(false);
  const canSave = booksTouched || region.country !== null;

  return (
    <div className="min-h-dvh bg-[#f7f9f7] text-[#063f46] flex flex-col">
      <header className="border-b border-[#DCE9EA] bg-white">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <span className="text-sm font-semibold tracking-tight">
            Court <span className="text-[#075B5C]">Context</span>
          </span>
        </div>
      </header>

      <main className="mx-auto w-full max-w-2xl flex-1 px-4 pt-6 pb-32 sm:px-6 sm:pt-10">
        <h1 className="text-2xl font-semibold tracking-tight">{COPY.title}</h1>
        <p className="mt-2 text-sm text-[#4a6366]">{COPY.body}</p>

        <div className="mt-6">
          {!loaded ? (
            <div className="flex items-center gap-2 py-10 text-sm text-[#4a6366]">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading your settings…
            </div>
          ) : (
            <div className="grid gap-6">
              <section aria-label={COPY.regionLabel}>
                <h2 className="mb-2 text-sm font-medium">{COPY.regionLabel}</h2>
                <RegionFields value={region} onChange={setRegion} />
              </section>
              <BookPicker country={region.country} region={region.region} selected={books} onChange={setBooks} />
            </div>
          )}
        </div>

        {error ? (
          <p className="mt-4 text-sm text-red-700" role="alert">
            {error}
          </p>
        ) : null}
      </main>

      <footer className="fixed inset-x-0 bottom-0 border-t border-[#DCE9EA] bg-white/95 backdrop-blur-sm pb-[env(safe-area-inset-bottom)]">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <button
            type="button"
            onClick={() => void finish(true)}
            disabled={saving || !loaded}
            className="min-h-[44px] px-2 text-sm text-[#4a6366] hover:text-[#063f46] disabled:opacity-50"
          >
            {mode === 'books' ? 'Cancel' : 'Skip for now'}
          </button>
          <button
            type="button"
            onClick={save}
            disabled={saving || !loaded || !canSave}
            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#063f46] px-5 text-sm font-semibold text-white hover:bg-[#075B5C] disabled:opacity-40"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
            {mode === 'books' ? 'Save' : 'Save and continue'}
          </button>
        </div>
      </footer>
    </div>
  );
}
