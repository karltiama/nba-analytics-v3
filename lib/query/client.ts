/**
 * Browser QueryClient singleton. Do not import this from Server Components
 * for request-scoped work — create a fresh client per RSC request instead.
 */
'use client';

import { QueryClient } from '@tanstack/react-query';
import { defaultQueryOptions } from '@/lib/query/policies';

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        ...defaultQueryOptions,
      },
    },
  });
}

let browserQueryClient: QueryClient | undefined;

/** Stable browser client across authenticated navigations. */
export function getBrowserQueryClient(): QueryClient {
  if (typeof window === 'undefined') {
    // SSR / RSC: never reuse across requests.
    return makeQueryClient();
  }
  if (!browserQueryClient) {
    browserQueryClient = makeQueryClient();
  }
  return browserQueryClient;
}

/** Drop all cached queries (sign-out / account change). */
export function clearBrowserQueryClient(): void {
  if (typeof window === 'undefined') return;
  browserQueryClient?.clear();
}
