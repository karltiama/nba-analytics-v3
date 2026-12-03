-- Injury raw retention restricted delete executor.
-- Login role keeps SELECT only on raw.player_injuries (+ read deps).
-- Deletes run only through this SECURITY DEFINER function with an exact bounded manifest.
-- Do not grant DELETE to the login role. Do not apply while egress is exhausted unless
-- a reviewed production canary explicitly authorizes expire-only after archives exist.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_injury_raw_retention_definer') THEN
    CREATE ROLE court_context_injury_raw_retention_definer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_injury_raw_retention') THEN
    CREATE ROLE court_context_injury_raw_retention
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE postgres TO court_context_injury_raw_retention;
GRANT USAGE ON SCHEMA raw, analytics TO court_context_injury_raw_retention;
GRANT USAGE ON SCHEMA raw, analytics TO court_context_injury_raw_retention_definer;

GRANT SELECT ON TABLE raw.player_injuries TO court_context_injury_raw_retention;
GRANT SELECT ON TABLE raw.injury_pull_runs TO court_context_injury_raw_retention;
GRANT SELECT ON TABLE analytics.games TO court_context_injury_raw_retention;
GRANT SELECT ON TABLE analytics.player_injury_status_current TO court_context_injury_raw_retention;
GRANT SELECT ON TABLE analytics.player_injury_status_history TO court_context_injury_raw_retention;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.player_injuries FROM court_context_injury_raw_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.injury_pull_runs FROM court_context_injury_raw_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE analytics.player_injury_status_current FROM court_context_injury_raw_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE analytics.player_injury_status_history FROM court_context_injury_raw_retention;

-- UPDATE required for SELECT ... FOR UPDATE on modern PostgreSQL.
GRANT SELECT, UPDATE, DELETE ON TABLE raw.player_injuries TO court_context_injury_raw_retention_definer;
GRANT SELECT ON TABLE raw.injury_pull_runs TO court_context_injury_raw_retention_definer;
GRANT SELECT ON TABLE analytics.games TO court_context_injury_raw_retention_definer;

CREATE OR REPLACE FUNCTION raw.expire_injury_raw_retention(manifest jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  item jsonb;
  expected integer;
  deleted integer := 0;
  v_manifest_id uuid;
  v_created_at timestamptz;
  v_expires_at timestamptz;
  v_retention_days integer;
  v_snapshot_id bigint;
  v_pull_run_id bigint;
  v_created timestamptz;
  v_open integer;
BEGIN
  IF manifest IS NULL
     OR manifest->>'schema_version' IS DISTINCT FROM 'injury-raw-retention-manifest.v1'
     OR manifest->>'scope' IS DISTINCT FROM 'raw.player_injuries'
     OR manifest->>'max_batch' IS DISTINCT FROM '2000' THEN
    RAISE EXCEPTION 'manifest_rejected';
  END IF;

  BEGIN
    v_manifest_id := (manifest->>'manifest_id')::uuid;
    v_created_at := (manifest->>'created_at')::timestamptz;
    v_expires_at := (manifest->>'expires_at')::timestamptz;
    v_retention_days := (manifest->>'retention_days')::integer;
  EXCEPTION
    WHEN invalid_text_representation OR datetime_field_overflow THEN
      RAISE EXCEPTION 'manifest_rejected';
  END;

  IF v_manifest_id IS NULL OR v_created_at IS NULL OR v_expires_at IS NULL
     OR v_retention_days IS DISTINCT FROM 7
     OR v_created_at > statement_timestamp() + interval '5 seconds'
     OR v_expires_at <= statement_timestamp()
     OR v_expires_at > v_created_at + interval '15 minutes' THEN
    RAISE EXCEPTION 'manifest_expired';
  END IF;

  IF jsonb_typeof(manifest->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'manifest_rejected';
  END IF;

  expected := jsonb_array_length(manifest->'items');
  IF expected IS NULL OR expected < 1 OR expected > 2000 THEN
    RAISE EXCEPTION 'batch_limit_exceeded';
  END IF;

  -- Refuse when any recent incomplete pull is still open (active acquisition).
  SELECT count(*)::integer INTO v_open
  FROM raw.injury_pull_runs p
  WHERE p.status = 'started'
    AND p.pulled_at > statement_timestamp() - interval '2 hours';
  IF v_open > 0 THEN
    RAISE EXCEPTION 'active_acquisition';
  END IF;

  FOR item IN
    SELECT value
    FROM jsonb_array_elements(manifest->'items') AS t(value)
    ORDER BY (value->>'snapshotId')::bigint
  LOOP
    v_snapshot_id := (item->>'snapshotId')::bigint;
    v_pull_run_id := (item->>'pullRunId')::bigint;
    IF v_snapshot_id IS NULL OR v_pull_run_id IS NULL THEN
      RAISE EXCEPTION 'manifest_rejected';
    END IF;
    IF item->>'archiveKey' IS NULL OR item->>'archiveKey' = '' THEN
      RAISE EXCEPTION 'incomplete_metadata';
    END IF;

    SELECT r.created_at INTO v_created
    FROM raw.player_injuries r
    WHERE r.snapshot_id = v_snapshot_id
      AND r.pull_run_id = v_pull_run_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'row_missing';
    END IF;

    IF (v_created AT TIME ZONE 'America/New_York')::date
         >= (statement_timestamp() AT TIME ZONE 'America/New_York')::date - v_retention_days THEN
      RAISE EXCEPTION 'row_not_eligible';
    END IF;

    DELETE FROM raw.player_injuries r WHERE r.snapshot_id = v_snapshot_id;
    deleted := deleted + 1;
  END LOOP;

  IF deleted IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'delete_count_mismatch';
  END IF;

  RETURN jsonb_build_object(
    'deleted', deleted,
    'manifest_id', v_manifest_id,
    'retention_days', v_retention_days
  );
END;
$fn$;

ALTER FUNCTION raw.expire_injury_raw_retention(jsonb) OWNER TO court_context_injury_raw_retention_definer;
REVOKE ALL ON FUNCTION raw.expire_injury_raw_retention(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION raw.expire_injury_raw_retention(jsonb) TO court_context_injury_raw_retention;
