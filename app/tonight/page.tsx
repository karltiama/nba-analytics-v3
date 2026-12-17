import type { Metadata } from 'next';
import { Suspense } from 'react';
import { MarketingHeader } from '@/components/landing/MarketingHeader';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { TonightClient } from './TonightClient';

export const metadata: Metadata = {
  title: "Tonight's NBA games in context | Court Context",
  description:
    'Every NBA game tonight with the story behind it: rest, injuries, recent form and the lines that matter. No account needed.',
};

async function isSignedIn(): Promise<boolean> {
  try {
    const supabase = await createSupabaseServerClient();
    const { data } = await supabase.auth.getUser();
    return Boolean(data.user);
  } catch {
    return false;
  }
}

/**
 * Public slate page. Logged-out visitors see the same story-first cards as the
 * dashboard, so the product shows its value before asking for an account.
 * Signup is asked for only at actions that need one (props, parlays, books).
 */
export default async function TonightPage() {
  const signedIn = await isSignedIn();

  return (
    <div className="min-h-screen bg-[#f7f9f7] text-[#063f46] relative flex flex-col">
      <MarketingHeader />
      <main className="relative z-10 w-full max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 pt-24 sm:pt-32 pb-28 flex-1">
        <Suspense fallback={null}>
          <TonightClient signedIn={signedIn} />
        </Suspense>
      </main>
      <SiteFooter />
    </div>
  );
}
