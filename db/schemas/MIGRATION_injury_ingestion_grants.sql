-- Restricted injury writes for court_context_ingestion.
-- R6A.2 found the injuries Lambda already uses this login, but injury
-- relations had no INSERT/UPDATE/sequence grants. Without these the
-- collector cannot persist. No DELETE on raw or history. DELETE on
-- analytics.player_injury_status_current is required for leave-report
-- removals only. No new role. Apply once with a privileged session.

BEGIN;

GRANT SELECT, INSERT, UPDATE ON TABLE raw.injury_pull_runs TO court_context_ingestion;
GRANT SELECT, INSERT, UPDATE ON TABLE raw.player_injuries TO court_context_ingestion;
GRANT SELECT, INSERT, UPDATE ON TABLE raw.injury_collection_baselines TO court_context_ingestion;
GRANT USAGE, SELECT ON SEQUENCE raw.injury_pull_runs_pull_run_id_seq TO court_context_ingestion;
GRANT USAGE, SELECT ON SEQUENCE raw.player_injuries_snapshot_id_seq TO court_context_ingestion;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE analytics.player_injury_status_current TO court_context_ingestion;
GRANT SELECT, INSERT, UPDATE ON TABLE analytics.player_injury_status_history TO court_context_ingestion;
GRANT USAGE, SELECT ON SEQUENCE analytics.player_injury_status_history_id_seq TO court_context_ingestion;

GRANT SELECT, INSERT, UPDATE ON TABLE analytics.player_identity_unresolved TO court_context_ingestion;
GRANT SELECT ON TABLE analytics.player_provider_ids TO court_context_ingestion;
GRANT SELECT ON TABLE analytics.players TO court_context_ingestion;
GRANT SELECT ON TABLE analytics.teams TO court_context_ingestion;

COMMIT;
