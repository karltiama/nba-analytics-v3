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
- Recent Form: `['cc','recent-form','strip', season, asOfEt, stat, limit]`.
- Scoreboard: `['cc','scoreboard','date', dateEt]`.
- Scoreboard context (injury/rest): `['cc','scoreboard-context','date', dateEt]`.
- Stored odds: `['cc','stored-odds','date', dateEt, 'slate', slateKey]`.
- Insights: `['cc','insights','recent', season]`.
- Bet Feed: `['cc','bet-feed','user', userId, 'date', dateEt]`.
- Account-private data **must** include a user id segment.

## Freshness policies

See `lib/query/policies.ts`. Client `staleTime` is **not** source-data freshness.

| Dataset | Client policy (summary) | Source freshness |
|---|---|---|
| Recent Form | 5m stale; remount revalidate when stale; `keepPreviousData` gated by UI | `through` / `stale` on payload |
| Scoreboard | 15s stale; lifecycle `refetchInterval` | Collector timestamps; finals stop polling |
| Card context | 2m stale; 5m interval while pregame | Injury `asOfLabel` / acquisition time |
| Stored odds | ~90s stale; ≥2m interval | 45-minute quote actionability in presentation |
| Insights | 5m stale | Through-date / coverage on payload |
| Profile / Bet Feed | account-scoped; no public server cache | Auth every request |

## Auth and isolation

- Protected routes still authenticate every HTTP request.
- Shared **server** cache (`unstable_cache`) holds only league-wide strip/insights aggregates — never account fields. Auth runs **before** cache lookup.
- Profile and feed SQL run under `withVerifiedDatabaseUser` so RLS sees `auth.uid()`.
- On `SIGNED_OUT` / account change / Header sign-out: `clearBrowserQueryClient()`.
- Do not persist the query cache to `localStorage` in this phase.
- 401/4xx: no automatic retries (`policies.ts`).

## Server cache (Recent Form)

- Module: `lib/betting/trending-strip-server.ts`.
- TTL ≈ 300s via Next `unstable_cache`.
- MISS Server-Timing includes `acquire`, `through`, `sql` (pool acquire vs SQL).
- Limitation: no ingestion-triggered invalidation yet — TTL + calc-version bumps.

## Loading / errors

- Skeleton only when no usable data for the **current** query key.
- `keepPreviousData` / `isPlaceholderData`: never show previous-stat or previous-slate content under a new label (Recent Form requires `data.stat === selectedStat && !isPlaceholderData`).
- Background refresh: keep content; show a subtle “Updating…” affordance.
- Failed refresh: keep last valid result; disclose failure.
- Optional widgets (Bet Feed, insights) must not block the slate.

## Dashboard consumers (PERF.4)

Migrated: scoreboard, scoreboard context, stored odds, insights, Bet Feed, profile (Header/OnboardingGate), Recent Form (PERF.2/3).

Not migrated (by design): AI slate briefing fetch, opening-night preview, Props Explorer surfaces.

## Migration guidance

1. Add a typed hook under the feature (`use-trending-strip.ts` pattern).
2. Use `queryKeys` + an explicit policy override.
3. Prefer eliminating redundant requests over adding concurrency.
4. Keep auth on the API; consider shared `unstable_cache` only for league-wide payloads.
5. Add auth-transition and cache-isolation tests for protected keys.
