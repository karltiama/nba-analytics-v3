# Production security (Phase 1)

Concise reference for auth, cron, destructive prune, and the offseason freeze. Operational deploy steps live in [deployment-checklist.md](./deployment-checklist.md).

## User / API auth

- **Pages** under `/betting/*`: session middleware (`proxy.ts` → `lib/supabase/middleware.ts`) redirects unauthenticated browsers to `/login`. If `NEXT_PUBLIC_SUPABASE_URL` or `NEXT_PUBLIC_SUPABASE_ANON_KEY` is missing, betting HTML still redirects to `/login?error=auth_config` (does not render as public). `/api/betting/*` is not redirected so handlers can return JSON 401.
- **APIs** under `/api/betting/*`: handlers call `requireBettingAuth` → `resolveSupabaseAuth` (cookie session or `Authorization: Bearer`). Failure → **401** JSON `{ "error": "Unauthorized" }`. Do not rely on the HTML redirect for APIs.
- Same-origin browser `fetch('/api/betting/...')` sends cookies by default. Prefer `credentials: 'include'` when calling user profile/settings routes.
- **Logout**: `supabase.auth.signOut()` clears the session; subsequent `/betting` hits require login again.

## Cron auth

- Shared gate: `lib/auth/cron-auth.ts`.
- Production requires `CRON_SECRET` (or route-specific override where documented). Missing secret → **503**; bad/missing auth → **401**.
- Prefer `Authorization: Bearer <secret>`; `?secret=` is for manual checks only (can appear in logs).

## Destructive prune safeguards (`/api/cron/prune-props`)

Deletes are fail-closed. Destructive work requires **all** of:

1. Valid cron auth  
2. `PRUNE_ENABLED=1`  
3. `DATA_MODE=live_api`  
4. `OFFSEASON_MODE=0`  
5. `CRON_DRY_RUN=0`  
6. Archive verification (S3) before raw deletion  
7. Closing-line completeness before raw deletion  
8. Max-delete guard (percent/row caps; large deletes need `PRUNE_ALLOW_LARGE_DELETE=1`)

Missing or freeze-mode flags → skip / no deletes. Never treat missing `DATA_MODE` as live.

## Daily injury backup and cleanup (`nba-injury-retention` Lambda)

Backs up each finished Eastern day of `raw.player_injuries` to S3, then deletes days older than 7 days. Code: `lib/injuries/daily-retention.ts`. Infrastructure: `infra/injury-retention.tf` (off until `injury_retention_create = true`).

- A day is deleted only after every row matches the S3 copy read back in the same run. A mismatch keeps the day, leaves the backup alone and fails the run.
- Deleting also needs `INJURY_RETENTION_MODE=execute` and the four flags above. Without them the job only backs up.
- The login `court_context_injury_retention` cannot delete directly. `raw.expire_player_injuries_day` refuses anything from the last 7 days or with a different row count.
- It does not use the transition-coverage gate in `lib/prune/injury-coverage-gate.ts`, which reports gaps once old raw rows are gone. Missed history can be rebuilt from the S3 copy.
- The same run also backs up and cleans `raw.odds_snapshots` (code: `lib/odds/daily-retention.ts`), keeping 14 days. It is off until `odds_retention_mode` is set and `db/schemas/MIGRATION_odds_retention.sql` has run. Deleting needs `odds_retention_mode = "execute"`, the same four flags and `injury_retention_mode = "execute"`. `raw.expire_odds_snapshots_day` refuses anything from the last 14 days. The odds step never touches `analytics.game_odds_*`, which serve line movement. Both tables share `lib/retention/daily-raw-retention.ts`.

## Production freeze posture (current)

Until intentionally thawed for in-season ops:

| Variable | Production value |
|----------|------------------|
| `DATA_MODE` | `replay` |
| `OFFSEASON_MODE` | `1` |
| `CRON_DRY_RUN` | `1` |
| `PRUNE_ENABLED` | **unset** (do not set to `1`) |

Schedulers may still fire; jobs should no-op. Do not run a destructive prune to “test” safety.

Terraform (`infra/lambda.tf`) merges freeze defaults (`DATA_MODE=replay`, `OFFSEASON_MODE=1`, `CRON_DRY_RUN=1`) under each Lambda env map. Explicit tfvars values win. Missing keys must not become `live_api` / in-season. Lambda runtimes treat missing `DATA_MODE` as not live (skip mutations). Thaw only by setting `DATA_MODE=live_api` with `OFFSEASON_MODE=0` and `CRON_DRY_RUN=0`.

## Secrets vs ordinary configuration

**Secrets** (never commit; rotate if exposed):

- `SUPABASE_DB_URL` (DB password in URI)
- `CRON_SECRET` / `PAPER_SETTLE_CRON_SECRET`
- `BALLDONTLIE_API_KEY` (and typo alias)
- AWS access keys / Terraform sensitive env maps
- Supabase **service role** key (if used)
- `OPENAI_API_KEY` and similar third-party keys

**Ordinary / public configuration** (safe in client or docs as placeholders):

- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- Freeze flags: `DATA_MODE`, `OFFSEASON_MODE`, `CRON_DRY_RUN`, `PRUNE_ENABLED`
- Season knobs: `CURRENT_ANALYTICS_SEASON`
- Bucket names / regions (`NBA_DATA_BUCKET`, `AWS_REGION`) when not paired with keys
- Placeholders in `.env.example` and `infra/terraform.tfvars.example`

Local Lambda secrets belong only in **untracked** `infra/terraform.tfvars` (`*.tfvars` is gitignored). Rotating a password at the provider does not update Vercel/Lambda until those env stores are updated to match.

**BALLDONTLIE ingestion key:** AWS source of truth is `infra/terraform.tfvars` (`lambda_env`, `odds_lambda_env`, `injuries_lambda_env`, `player_props_lambda_env`). Those maps are also stored in Terraform state (`sensitive = true` redacts CLI output; state still holds the value). There is no Secrets Manager / SSM lookup. `terraform apply` replaces Lambda env from tfvars — do not rely on a console-only key edit. Local CLI canaries read repo-root `.env` (`BALLDONTLIE_API_KEY`, typo alias `BALDONTLIE_API_KEY`). Keep copies aligned with `npx tsx scripts/ops/2026-bdl-credential-alignment.ts` (fingerprint only). Vercel Next.js serving does not read this key.
