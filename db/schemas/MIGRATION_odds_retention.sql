-- Daily raw odds backup and cleanup, run by the injury retention job and its login.
-- Run after MIGRATION_injury_retention.sql. The login reads raw.odds_snapshots and cannot delete from it
-- directly. Rows leave only through raw.expire_odds_snapshots_day, one finished day at a time, when the
-- count and id range match what the job has just compared with S3.

BEGIN;

GRANT SELECT ON TABLE raw.odds_snapshots TO court_context_injury_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.odds_snapshots FROM court_context_injury_retention;
GRANT SELECT, DELETE ON TABLE raw.odds_snapshots TO court_context_injury_retention_definer;

CREATE OR REPLACE FUNCTION raw.expire_odds_snapshots_day(
  p_day date,
  p_expected_rows integer,
  p_first_id bigint,
  p_last_id bigint
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_rows integer;
  v_first bigint;
  v_last bigint;
  v_deleted integer;
BEGIN
  IF p_day IS NULL OR p_expected_rows IS NULL OR p_first_id IS NULL OR p_last_id IS NULL
     OR p_expected_rows < 1 OR p_expected_rows > 20000 THEN
    RAISE EXCEPTION 'odds_retention_rejected';
  END IF;

  -- Fixed at 14 days here so no setting in the job can shorten it.
  IF p_day >= (statement_timestamp() AT TIME ZONE 'America/New_York')::date - 14 THEN
    RAISE EXCEPTION 'odds_retention_too_recent';
  END IF;

  SELECT count(*)::integer, min(r.snapshot_id), max(r.snapshot_id)
    INTO v_rows, v_first, v_last
  FROM raw.odds_snapshots AS r
  WHERE (r.created_at AT TIME ZONE 'America/New_York')::date = p_day;

  IF v_rows IS DISTINCT FROM p_expected_rows
     OR v_first IS DISTINCT FROM p_first_id
     OR v_last IS DISTINCT FROM p_last_id THEN
    RAISE EXCEPTION 'odds_retention_rows_changed';
  END IF;

  DELETE FROM raw.odds_snapshots AS r
  WHERE (r.created_at AT TIME ZONE 'America/New_York')::date = p_day;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF v_deleted IS DISTINCT FROM p_expected_rows THEN
    RAISE EXCEPTION 'odds_retention_rows_changed';
  END IF;
  RETURN v_deleted;
END;
$fn$;

-- The new owner needs CREATE on the schema while ownership moves. Both grants are removed again below.
GRANT CREATE ON SCHEMA raw TO court_context_injury_retention_definer;
GRANT court_context_injury_retention_definer TO CURRENT_USER;
ALTER FUNCTION raw.expire_odds_snapshots_day(date, integer, bigint, bigint)
  OWNER TO court_context_injury_retention_definer;
REVOKE CREATE ON SCHEMA raw FROM court_context_injury_retention_definer;

SET LOCAL ROLE court_context_injury_retention_definer;
REVOKE ALL ON FUNCTION raw.expire_odds_snapshots_day(date, integer, bigint, bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION raw.expire_odds_snapshots_day(date, integer, bigint, bigint)
  TO court_context_injury_retention;
RESET ROLE;
REVOKE court_context_injury_retention_definer FROM CURRENT_USER;

COMMIT;
