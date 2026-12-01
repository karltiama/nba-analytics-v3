-- Prepared historical writer fence. Not authorized for production in R4B.
-- Do not run this against the production database until the migration runbook
-- is separately authorized. Passwords are set out of band and are not in this file.
--
-- A REVOKE from a superuser does not stop that superuser. Ownership moves to
-- court_context_schema_owner, which cannot log in. Runtime roles are not members
-- of that owner. Row level security is enabled with no policy, so a runtime role
-- that later receives a mistaken GRANT still cannot read or write these tables.
-- FORCE ROW LEVEL SECURITY is not used: it would also block the owner, including
-- the views that read these tables. The owner bypass remains available only to a
-- session that can SET ROLE court_context_schema_owner.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_schema_owner') THEN
    CREATE ROLE court_context_schema_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_operator') THEN
    CREATE ROLE court_context_operator LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_website') THEN
    CREATE ROLE court_context_website LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_ingestion') THEN
    CREATE ROLE court_context_ingestion LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_finalizer_read') THEN
    CREATE ROLE court_context_finalizer_read LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_retention') THEN
    CREATE ROLE court_context_retention LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
END $$;

GRANT court_context_schema_owner TO court_context_operator;

ALTER TABLE raw.player_prop_snapshots_v2 OWNER TO court_context_schema_owner;
ALTER TABLE research.prop_decision_lines OWNER TO court_context_schema_owner;
ALTER TABLE research.prop_first_seen_lines OWNER TO court_context_schema_owner;

REVOKE ALL ON TABLE raw.player_prop_snapshots_v2 FROM PUBLIC;
REVOKE ALL ON TABLE research.prop_decision_lines FROM PUBLIC;
REVOKE ALL ON TABLE research.prop_first_seen_lines FROM PUBLIC;

REVOKE ALL ON TABLE raw.player_prop_snapshots_v2 FROM court_context_website, court_context_ingestion, court_context_finalizer_read, court_context_retention;
REVOKE ALL ON TABLE research.prop_decision_lines FROM court_context_website, court_context_ingestion, court_context_finalizer_read, court_context_retention;
REVOKE ALL ON TABLE research.prop_first_seen_lines FROM court_context_website, court_context_ingestion, court_context_finalizer_read, court_context_retention;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    EXECUTE 'REVOKE ALL ON TABLE raw.player_prop_snapshots_v2 FROM postgres';
    EXECUTE 'REVOKE ALL ON TABLE research.prop_decision_lines FROM postgres';
    EXECUTE 'REVOKE ALL ON TABLE research.prop_first_seen_lines FROM postgres';
  END IF;
END $$;

ALTER TABLE raw.player_prop_snapshots_v2 ENABLE ROW LEVEL SECURITY;
ALTER TABLE research.prop_decision_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE research.prop_first_seen_lines ENABLE ROW LEVEL SECURITY;

ALTER DEFAULT PRIVILEGES FOR ROLE court_context_schema_owner IN SCHEMA raw REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE court_context_schema_owner IN SCHEMA research REVOKE ALL ON TABLES FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA raw REVOKE ALL ON TABLES FROM PUBLIC';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA research REVOKE ALL ON TABLES FROM PUBLIC';
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    WHERE p.prosecdef
      AND pg_get_functiondef(p.oid) ~* 'player_prop_snapshots_v2|prop_decision_lines|prop_first_seen_lines'
  ) THEN
    RAISE EXCEPTION 'security definer function references a retired historical relation';
  END IF;
END $$;

GRANT USAGE ON SCHEMA raw, research TO court_context_schema_owner;
GRANT USAGE ON SCHEMA raw, research, analytics TO court_context_website, court_context_ingestion, court_context_retention, court_context_operator;
GRANT USAGE ON SCHEMA analytics, raw TO court_context_finalizer_read;
GRANT SELECT ON TABLE analytics.games, raw.player_prop_game_runs TO court_context_finalizer_read;
