'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import { clearBrowserQueryClient, getBrowserQueryClient } from '@/lib/query/client';

/**
 * App-wide TanStack Query provider for authenticated betting chrome.
 * Browser client is a module singleton; SSR gets a fresh client per render tree.
 */
export function AppQueryProvider({ children }: { children: ReactNode }) {
  const [client] = useState(() => getBrowserQueryClient());

  useEffect(() => {
    const supabase = createSupabaseBrowserClient();
    let activeUserId: string | null = null;

    void supabase.auth.getUser().then((result: { data: { user: { id: string } | null } }) => {
      activeUserId = result.data.user?.id ?? null;
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(
      (event: string, session: { user?: { id: string } | null } | null) => {
        const nextId = session?.user?.id ?? null;
        if (event === 'SIGNED_OUT') {
          clearBrowserQueryClient();
          activeUserId = null;
          return;
        }
        if (event === 'SIGNED_IN' || event === 'USER_UPDATED') {
          if (activeUserId && nextId && activeUserId !== nextId) {
            clearBrowserQueryClient();
          }
          activeUserId = nextId;
        }
      }
    );

    return () => subscription.unsubscribe();
  }, []);

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
