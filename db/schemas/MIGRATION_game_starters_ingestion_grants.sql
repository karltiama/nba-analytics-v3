-- Nightly starters writes for court_context_ingestion.
-- nightly-bdl-updater logs in as court_context_ingestion. Its starters step reads
-- Final games without starters and replaces one game's rows at a time
-- (GAME_STARTERS_DELETE_FOR_GAME_SQL + GAME_STARTERS_UPSERT_SQL in lib/postgame/writes.ts).
-- Before this file the login had no privilege on analytics.game_starters, so the
-- step could not run. DELETE is the targeted per-game, per-season replace only.
-- The identity reads (player_provider_ids, players) are already granted.
-- No new role. Apply once with a privileged session, before the nightly deploy.

BEGIN;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE analytics.game_starters TO court_context_ingestion;

COMMIT;
