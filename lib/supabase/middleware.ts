import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

export function isBettingHtmlPath(pathname: string): boolean {
  return (
    (pathname === '/betting' || pathname.startsWith('/betting/')) &&
    !pathname.startsWith('/api/')
  );
}

/**
 * Betting pages guests may open. Props Explorer browsing is Free-tier and
 * public so visitors see the product before signing up; saving, paper bets and
 * books still need an account (their APIs return 401 and the page sends guests
 * to signup).
 */
export function isPublicBettingHtmlPath(pathname: string): boolean {
  return pathname === '/betting/props-explorer';
}

export function isDashboardHtmlPath(pathname: string): boolean {
  return pathname === '/dashboard' || pathname.startsWith('/dashboard/');
}

export function isOpsHtmlPath(pathname: string): boolean {
  return pathname === '/ops' || pathname.startsWith('/ops/');
}

export function isBillingHtmlPath(pathname: string): boolean {
  return pathname === '/billing' || pathname.startsWith('/billing/');
}

export function isAdminHtmlPath(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/');
}

export function isWelcomeHtmlPath(pathname: string): boolean {
  return pathname === '/welcome' || pathname.startsWith('/welcome/');
}

export function isSessionProtectedHtmlPath(pathname: string): boolean {
  return (
    isWelcomeHtmlPath(pathname) ||
    (isBettingHtmlPath(pathname) && !isPublicBettingHtmlPath(pathname)) ||
    isDashboardHtmlPath(pathname) ||
    isOpsHtmlPath(pathname) ||
    isBillingHtmlPath(pathname) ||
    isAdminHtmlPath(pathname)
  );
}

export function isSupabaseBrowserAuthConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  return Boolean(url && anonKey);
}

function redirectToLogin(request: NextRequest, extraParams?: Record<string, string>) {
  const pathname = request.nextUrl.pathname;
  const loginUrl = new URL('/login', request.url);
  loginUrl.searchParams.set('next', `${pathname}${request.nextUrl.search}`);
  if (extraParams) {
    for (const [key, value] of Object.entries(extraParams)) {
      loginUrl.searchParams.set(key, value);
    }
  }
  return NextResponse.redirect(loginUrl);
}

export async function updateSession(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  // Dashboard moved off /betting. Exact path only — nested routes stay put.
  if (pathname === '/betting') {
    const url = request.nextUrl.clone();
    url.pathname = '/dashboard';
    return NextResponse.redirect(url);
  }

  let supabaseResponse = NextResponse.next({ request });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  // Protected HTML must not render when auth config is missing (fail-closed).
  // `/api/betting/*`, `/api/ops/*`, and `/api/admin/*` stay unblocked here so handlers can return JSON 401/403.
  if (!url || !anonKey) {
    if (isSessionProtectedHtmlPath(pathname)) {
      return redirectToLogin(request, { error: 'auth_config' });
    }
    return supabaseResponse;
  }

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        supabaseResponse = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => supabaseResponse.cookies.set(name, value, options));
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (isSessionProtectedHtmlPath(pathname) && !user) {
    // Guests often arrive here from public pages like /tonight. Say why, and offer signup.
    const redirectResponse = redirectToLogin(request, { notice: 'account_needed' });
    for (const c of supabaseResponse.cookies.getAll()) {
      redirectResponse.cookies.set(c.name, c.value);
    }
    return redirectResponse;
  }

  return supabaseResponse;
}
