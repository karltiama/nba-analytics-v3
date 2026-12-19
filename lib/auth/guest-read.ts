/**
 * Read-only betting APIs that guests may call (Props Explorer browsing is Free
 * and public). The bodies hold no user data, so a guest's successful response
 * can sit in the edge cache briefly; that keeps anonymous traffic from turning
 * into one database or S3 read per request. Signed-in responses are untouched.
 */
import type { NextResponse } from 'next/server';

export const GUEST_READ_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=120';

export function withGuestReadCache(response: NextResponse, guest: boolean): NextResponse {
  if (guest && response.status === 200) {
    response.headers.set('Cache-Control', GUEST_READ_CACHE_CONTROL);
  }
  return response;
}
