# Client server-state (TanStack Query)

Court Context uses **TanStack Query** for browser-side server-state: fetching, caching, deduplication, revalidation, and invalidation.

## Responsibility split

| Layer | Owns |
|---|---|
| TanStack Query | Client cache of API responses; request dedupe; background refresh |
| React local state | UI selection, drafts, ephemeral presentation |
| Next.js | Auth gates, API routes, `unstable_cache` for shared league computations, rendering |
| PostgreSQL | Authoritative relational stats |
| S3 | Current market boards, bulk history, archives |

TanStack Query **does not** replace server-side caching or SQL optimization.

## QueryClient lifetime

- Browser: one `QueryClient` singleton (`lib/query/client.ts`) across authenticated navigations.
- Server/RSC: never reuse a client across independent user requests (`getBrowserQueryClient` returns a fresh client when `window` is undefined).
- Provider: `AppQueryProvider` wraps `BettingAppShell` only (narrow client boundary).

## Query keys

Factories live in `lib/query/keys.ts`.

- Prefix with `cc`.
- League-wide Recent Form: `['cc', 'recent-form', 'strip', stat, limit]`.
- Account-private data **must** include a user id segment when migrated later.

## Freshness policies

See `lib/query/policies.ts`.

- Defaults are conservative; feature hooks override.
- Recent Form client: `staleTime` 5m, `gcTime` 30m, no interval polling, `refetchOnMount: false`, `refetchOnWindowFocus: true`.
- **Query-cache freshness ≠ source-data freshness.** Always surface `through` / stale / market eligibility from the API payload independently of TanStack timestamps.
- Do not extend market actionability via client cache.

## Auth and isolation

- Protected routes still authenticate every HTTP request.
- Shared **server** cache (`unstable_cache`) holds only league-wide strip/insights aggregates — never account fields. Auth runs **before** cache lookup.
- On `SIGNED_OUT` / account change / Header sign-out: `clearBrowserQueryClient()`.
- Do not persist the query cache to `localStorage` in this phase.
- 401/4xx: no automatic retries (`policies.ts`).

## Server cache (Recent Form)

- Module: `lib/betting/trending-strip-server.ts`.
- TTL ≈ 300s via Next `unstable_cache`.
- Keys include calc version, season, stat, bounded limit, ET day, max-age days.
- Limitation: no ingestion-triggered invalidation yet — TTL + calc-version bumps. Documented; do not add infra solely for invalidation.

## Loading / errors

- Skeleton only when no usable data for the **current** query key.
- Background refresh: keep content; show a subtle “Updating…” affordance.
- Failed refresh: keep last valid result + original `through`; disclose failure.
- Stat tabs: never display another tab’s numbers under the new label.

## Migration guidance

1. Add a typed hook under the feature (`use-trending-strip.ts` pattern).
2. Use `queryKeys` + an explicit policy override.
3. Keep auth on the API; consider shared `unstable_cache` only for league-wide payloads.
4. Add auth-transition and cache-isolation tests for protected keys.

First production consumer: Dashboard **Recent Form** (`TrendingPlayerStrip`). Do not migrate the whole app in one pass.
