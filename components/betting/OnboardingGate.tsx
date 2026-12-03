'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useUserProfile } from '@/lib/auth/use-user-profile';
import {
  resolveEligibility,
  shouldRouteToWelcome,
  welcomeHref,
  type OnboardingEligibility,
} from '@/lib/onboarding/contract';
import { patchOnboardingState, readOnboardingState } from '@/lib/onboarding/storage';

function currentPathWithoutOnboard(): string {
  if (typeof window === 'undefined') return '/dashboard';
  const params = new URLSearchParams(window.location.search);
  params.delete('onboard');
  const q = params.toString();
  return q ? `${window.location.pathname}?${q}` : window.location.pathname;
}

function stripOnboardParam(router: ReturnType<typeof useRouter>) {
  if (typeof window === 'undefined') return;
  if (!new URLSearchParams(window.location.search).has('onboard')) return;
  router.replace(currentPathWithoutOnboard());
}

/**
 * First-run routing. Signed-in users who have not finished setup are sent to the
 * /welcome page once (E9 modal retired). Guests are never interrupted.
 * Shares the account-scoped profile query with Header (one in-flight GET).
 */
export function OnboardingGate({ children }: { children?: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname() || '/dashboard';
  const searchParams = useSearchParams();

  const fromCtaRef = useRef<boolean | undefined>(undefined);
  if (fromCtaRef.current === undefined) {
    fromCtaRef.current = searchParams.get('onboard') === '1';
  }
  const launchedFromCta = fromCtaRef.current === true;

  const { data: profile, authResolved, isGuest, isError, isSuccess, isFetched } = useUserProfile({
    waitForSession: launchedFromCta,
  });

  const [eligibility, setEligibility] = useState<OnboardingEligibility | null>(null);

  useEffect(() => {
    if (!authResolved) return;
    const local = readOnboardingState();

    if (isGuest || isError) {
      const next = resolveEligibility({
        authenticated: false,
        localCompleted: local.completed,
      });
      setEligibility(next);
      stripOnboardParam(router);
      return;
    }

    // Wait until the shared profile query settles for authenticated users.
    if (!isFetched) return;

    const next = resolveEligibility({
      authenticated: true,
      onboardingCompletedAt: profile?.onboardingCompletedAt,
      createdAt: profile?.createdAt,
      localCompleted: local.completed,
    });
    setEligibility(next);
    if (next === 'existing_user_prompt') {
      patchOnboardingState({ existingPromptEligible: true });
    }
    if (
      !shouldRouteToWelcome(
        next,
        window.location.pathname,
        searchParams.get('preview'),
        launchedFromCta
      )
    ) {
      stripOnboardParam(router);
    }
  }, [
    authResolved,
    isGuest,
    isError,
    isFetched,
    isSuccess,
    profile?.onboardingCompletedAt,
    profile?.createdAt,
    launchedFromCta,
    router,
    searchParams,
  ]);

  const routeToWelcome =
    eligibility != null &&
    !isGuest &&
    !isError &&
    shouldRouteToWelcome(eligibility, pathname, searchParams.get('preview'), launchedFromCta);

  useEffect(() => {
    if (!routeToWelcome) return;
    router.replace(welcomeHref({ next: currentPathWithoutOnboard() }));
  }, [routeToWelcome, router]);

  return <>{children}</>;
}
