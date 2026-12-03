-- Props control retention restricted delete executor.
-- Login role keeps SELECT only. Deletes run only through this SECURITY DEFINER function
-- with an exact bounded manifest. Do not grant DELETE to the login role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_props_control_retention_definer') THEN
    CREATE ROLE court_context_props_control_retention_definer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_props_control_retention') THEN
    CREATE ROLE court_context_props_control_retention
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE postgres TO court_context_props_control_retention;
GRANT USAGE ON SCHEMA raw, analytics TO court_context_props_control_retention;
GRANT USAGE ON SCHEMA raw, analytics TO court_context_props_control_retention_definer;

GRANT SELECT ON TABLE raw.player_prop_game_runs TO court_context_props_control_retention;
GRANT SELECT ON TABLE raw.player_prop_pull_runs TO court_context_props_control_retention;
GRANT SELECT ON TABLE raw.player_prop_daily_attempts TO court_context_props_control_retention;
GRANT SELECT ON TABLE analytics.games TO court_context_props_control_retention;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.player_prop_game_runs FROM court_context_props_control_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.player_prop_pull_runs FROM court_context_props_control_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.player_prop_daily_attempts FROM court_context_props_control_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE analytics.games FROM court_context_props_control_retention;

-- UPDATE is required for SELECT ... FOR UPDATE on modern PostgreSQL.
GRANT SELECT, UPDATE, DELETE ON TABLE raw.player_prop_game_runs TO court_context_props_control_retention_definer;
GRANT SELECT, UPDATE, DELETE ON TABLE raw.player_prop_pull_runs TO court_context_props_control_retention_definer;
GRANT SELECT, UPDATE, DELETE ON TABLE raw.player_prop_daily_attempts TO court_context_props_control_retention_definer;
GRANT SELECT ON TABLE analytics.games TO court_context_props_control_retention_definer;

CREATE OR REPLACE FUNCTION raw.expire_props_control_retention(manifest jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  item jsonb;
  expected_game integer;
  expected_pull integer;
  expected_day integer;
  deleted_game integer := 0;
  deleted_pull integer := 0;
  deleted_day integer := 0;
  v_manifest_id uuid;
  v_created_at timestamptz;
  v_expires_at timestamptz;
  v_hot_days integer;
  v_pull_id bigint;
  v_game_id text;
  v_archive_key text;
  v_completed_at timestamptz;
  v_open_count integer;
  v_orphan_id bigint;
  v_et_day date;
  ts_format constant text := 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';
BEGIN
  IF manifest IS NULL
     OR manifest->>'schema_version' IS DISTINCT FROM 'props-control-retention-manifest.v1'
     OR manifest->>'scope' IS DISTINCT FROM 'raw.player_prop_control'
     OR manifest->>'max_batch' IS DISTINCT FROM '25' THEN
    RAISE EXCEPTION 'manifest_rejected';
  END IF;

  BEGIN
    v_manifest_id := (manifest->>'manifest_id')::uuid;
    v_created_at := (manifest->>'created_at')::timestamptz;
    v_expires_at := (manifest->>'expires_at')::timestamptz;
    v_hot_days := (manifest->>'hot_window_days')::integer;
  EXCEPTION
    WHEN invalid_text_representation OR datetime_field_overflow THEN
      RAISE EXCEPTION 'manifest_rejected';
  END;

  IF v_manifest_id IS NULL OR v_created_at IS NULL OR v_expires_at IS NULL OR v_hot_days IS DISTINCT FROM 14
     OR v_created_at > statement_timestamp() + interval '5 seconds'
     OR v_expires_at <= statement_timestamp()
     OR v_expires_at > v_created_at + interval '15 minutes' THEN
    RAISE EXCEPTION 'manifest_expired';
  END IF;

  IF jsonb_typeof(manifest->'game_runs') IS DISTINCT FROM 'array'
     OR jsonb_typeof(manifest->'orphan_pull_runs') IS DISTINCT FROM 'array'
     OR jsonb_typeof(manifest->'daily_attempts') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'manifest_rejected';
  END IF;

  expected_game := jsonb_array_length(manifest->'game_runs');
  expected_pull := jsonb_array_length(manifest->'orphan_pull_runs');
  expected_day := jsonb_array_length(manifest->'daily_attempts');
  IF expected_game IS NULL OR expected_game < 1 OR expected_game > 25 THEN
    RAISE EXCEPTION 'batch_limit_exceeded';
  END IF;
  IF expected_pull IS NULL OR expected_pull < 0 OR expected_pull > 25
     OR expected_day IS NULL OR expected_day < 0 OR expected_day > 25 THEN
    RAISE EXCEPTION 'batch_limit_exceeded';
  END IF;

  -- Lock and revalidate every game-run row in stable order.
  FOR item IN
    SELECT value
    FROM jsonb_array_elements(manifest->'game_runs') AS t(value)
    ORDER BY value->>'pull_run_id', value->>'game_id'
  LOOP
    v_pull_id := (item->>'pull_run_id')::bigint;
    v_game_id := item->>'game_id';
    v_archive_key := item->>'archive_key';
    IF v_pull_id IS NULL OR v_game_id IS NULL OR v_game_id = '' OR v_archive_key IS NULL OR v_archive_key = '' THEN
      RAISE EXCEPTION 'manifest_rejected';
    END IF;
    IF item->>'cold_key' IS NULL OR item->>'cold_sha256' IS NULL THEN
      RAISE EXCEPTION 'incomplete_metadata';
    END IF;

    SELECT gr.completed_at INTO v_completed_at
    FROM raw.player_prop_game_runs AS gr
    WHERE gr.pull_run_id = v_pull_id
      AND gr.game_id = v_game_id
      AND gr.status IN ('success', 'error')
      AND gr.archive_status = 'archived'
      AND gr.archive_key IS NOT DISTINCT FROM v_archive_key
      AND gr.completed_at IS NOT NULL
      AND gr.completed_at < statement_timestamp() - make_interval(days => v_hot_days)
    FOR UPDATE;
    IF NOT FOUND OR v_completed_at IS NULL THEN
      RAISE EXCEPTION 'candidate_changed';
    END IF;
    IF to_char(v_completed_at AT TIME ZONE 'UTC', ts_format) IS DISTINCT FROM item->>'completed_at' THEN
      RAISE EXCEPTION 'candidate_changed';
    END IF;

    SELECT count(*) INTO v_open_count
    FROM raw.player_prop_game_runs AS open_run
    WHERE open_run.game_id = v_game_id
      AND (open_run.status = 'started' OR open_run.archive_status IN ('pending', 'failed'));
    IF v_open_count > 0 THEN
      RAISE EXCEPTION 'open_acquisition';
    END IF;

    IF EXISTS (
      SELECT 1 FROM analytics.games AS g
      WHERE g.game_id = v_game_id AND g.status IS DISTINCT FROM 'Final'
    ) THEN
      RAISE EXCEPTION 'active_game';
    END IF;
  END LOOP;

  FOR item IN
    SELECT value
    FROM jsonb_array_elements(manifest->'game_runs') AS t(value)
    ORDER BY value->>'pull_run_id', value->>'game_id'
  LOOP
    DELETE FROM raw.player_prop_game_runs AS gr
    WHERE gr.pull_run_id = (item->>'pull_run_id')::bigint
      AND gr.game_id = item->>'game_id'
      AND gr.status IN ('success', 'error')
      AND gr.archive_status = 'archived'
      AND gr.archive_key IS NOT DISTINCT FROM item->>'archive_key';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'candidate_changed';
    END IF;
    deleted_game := deleted_game + 1;
  END LOOP;

  IF deleted_game IS DISTINCT FROM expected_game THEN
    RAISE EXCEPTION 'candidate_changed';
  END IF;

  FOR item IN
    SELECT value
    FROM jsonb_array_elements(manifest->'orphan_pull_runs') AS t(value)
    ORDER BY value
  LOOP
    v_orphan_id := (item #>> '{}')::bigint;
    IF v_orphan_id IS NULL THEN
      RAISE EXCEPTION 'manifest_rejected';
    END IF;
    DELETE FROM raw.player_prop_pull_runs AS pr
    WHERE pr.pull_run_id = v_orphan_id
      AND pr.status IN ('success', 'error')
      AND pr.completed_at < statement_timestamp() - make_interval(days => v_hot_days)
      AND NOT EXISTS (
        SELECT 1 FROM raw.player_prop_game_runs AS gr WHERE gr.pull_run_id = pr.pull_run_id
      );
    IF NOT FOUND THEN
      RAISE EXCEPTION 'candidate_changed';
    END IF;
    deleted_pull := deleted_pull + 1;
  END LOOP;

  IF deleted_pull IS DISTINCT FROM expected_pull THEN
    RAISE EXCEPTION 'candidate_changed';
  END IF;

  FOR item IN
    SELECT value
    FROM jsonb_array_elements(manifest->'daily_attempts') AS t(value)
    ORDER BY value
  LOOP
    v_et_day := (item #>> '{}')::date;
    IF v_et_day IS NULL THEN
      RAISE EXCEPTION 'manifest_rejected';
    END IF;
    DELETE FROM raw.player_prop_daily_attempts AS da
    WHERE da.et_day = v_et_day
      AND da.et_day < ((statement_timestamp() AT TIME ZONE 'America/New_York')::date - v_hot_days);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'candidate_changed';
    END IF;
    deleted_day := deleted_day + 1;
  END LOOP;

  IF deleted_day IS DISTINCT FROM expected_day THEN
    RAISE EXCEPTION 'candidate_changed';
  END IF;

  RETURN jsonb_build_object(
    'manifest_id', v_manifest_id,
    'deleted_game_runs', deleted_game,
    'deleted_orphan_pull_runs', deleted_pull,
    'deleted_daily_attempts', deleted_day
  );
END;
$fn$;

-- Supabase admin must hold the definer membership to transfer ownership.
-- New owner also needs CREATE on the schema for ALTER ... OWNER TO.
GRANT CREATE ON SCHEMA raw TO court_context_props_control_retention_definer;
GRANT court_context_props_control_retention_definer TO CURRENT_USER;
ALTER FUNCTION raw.expire_props_control_retention(jsonb)
  OWNER TO court_context_props_control_retention_definer;
REVOKE court_context_props_control_retention_definer FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA raw FROM court_context_props_control_retention_definer;

GRANT court_context_props_control_retention_definer TO CURRENT_USER;
SET ROLE court_context_props_control_retention_definer;
REVOKE ALL ON FUNCTION raw.expire_props_control_retention(jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION raw.expire_props_control_retention(jsonb)
  TO court_context_props_control_retention;
RESET ROLE;
REVOKE court_context_props_control_retention_definer FROM CURRENT_USER;
