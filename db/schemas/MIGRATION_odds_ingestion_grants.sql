-- Restricted odds writes for court_context_ingestion.
-- R4D cutover granted scoreboard odds display tables but omitted the dedicated
-- odds collector relations. Without these grants the Lambda cannot persist.
-- No DELETE. No new role. Apply once with a privileged session connection.

BEGIN;

GRANT SELECT, INSERT, UPDATE ON TABLE raw.odds_pull_runs TO court_context_ingestion;
GRANT SELECT, INSERT, UPDATE ON TABLE raw.odds_snapshots TO court_context_ingestion;
GRANT USAGE, SELECT ON SEQUENCE raw.odds_pull_runs_pull_run_id_seq TO court_context_ingestion;
GRANT USAGE, SELECT ON SEQUENCE raw.odds_snapshots_snapshot_id_seq TO court_context_ingestion;

GRANT SELECT, INSERT, UPDATE ON TABLE analytics.game_odds_current TO court_context_ingestion;
GRANT SELECT, INSERT, UPDATE ON TABLE analytics.game_odds_history TO court_context_ingestion;
GRANT SELECT, INSERT, UPDATE ON TABLE analytics.game_line_movement_summary TO court_context_ingestion;
GRANT USAGE, SELECT ON SEQUENCE analytics.game_odds_history_id_seq TO court_context_ingestion;

-- Games are already granted; keep explicit for odds eligibility reads.
GRANT SELECT ON TABLE analytics.games TO court_context_ingestion;

COMMIT;
