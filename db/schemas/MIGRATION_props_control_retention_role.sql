-- Props control retention restricted identity.
-- Plan mode: SELECT only on the three control tables (+ analytics.games for active slate).
-- Execute deletes remain unauthorized until a later reviewed canary grants the definer path.
-- Do not grant DELETE directly to the login role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_props_control_retention') THEN
    CREATE ROLE court_context_props_control_retention
      LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE postgres TO court_context_props_control_retention;
GRANT USAGE ON SCHEMA raw, analytics TO court_context_props_control_retention;

GRANT SELECT ON TABLE raw.player_prop_game_runs TO court_context_props_control_retention;
GRANT SELECT ON TABLE raw.player_prop_pull_runs TO court_context_props_control_retention;
GRANT SELECT ON TABLE raw.player_prop_daily_attempts TO court_context_props_control_retention;
GRANT SELECT ON TABLE analytics.games TO court_context_props_control_retention;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.player_prop_game_runs FROM court_context_props_control_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.player_prop_pull_runs FROM court_context_props_control_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.player_prop_daily_attempts FROM court_context_props_control_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE analytics.games FROM court_context_props_control_retention;

COMMENT ON ROLE court_context_props_control_retention IS
  'Props control retention planner/reader. Direct deletes are revoked. Execute canary uses a later reviewed definer function.';
