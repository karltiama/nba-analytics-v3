import type { Metadata } from 'next';
import { Suspense } from 'react';
import { MarketingHeader } from '@/components/landing/MarketingHeader';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { StreaksClient } from './StreaksClient';

export const metadata: Metadata = {
  title: 'NBA prop streaks for upcoming games | Court Context',
  description:
    'Players who cleared the line now posted in each of their last five games played or more, next to what the rest of their season says. No account needed.',
};

/** Public, like /tonight: a visitor sees the finding before being asked for an account. */
export default function StreaksPage() {
  return (
    <div className="min-h-screen bg-[#f7f9f7] text-[#063f46] relative flex flex-col">
      <MarketingHeader />
      <main className="relative z-10 w-full max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 pt-24 sm:pt-32 pb-16 flex-1">
        <Suspense fallback={null}>
          <StreaksClient />
        </Suspense>
      </main>
      <SiteFooter />
    </div>
  );
}
