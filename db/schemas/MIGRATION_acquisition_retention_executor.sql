-- PREPARED ONLY. Local isolated storage tests. Do not apply to production.
--
-- The append-only trigger stays. A delete is accepted only when the current
-- user is the NOLOGIN definer role and that same transaction inserted a
-- one-row permit for the request. A session variable cannot insert the permit.
-- court_context_retention can execute the function and cannot delete directly.
-- court_context_ingest gains no DELETE and no EXECUTE.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_retention_definer') THEN
    CREATE ROLE court_context_retention_definer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_retention') THEN
    CREATE ROLE court_context_retention
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'court_context_ingest') THEN
    CREATE ROLE court_context_ingest
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS raw.acquisition_retention_permit (
  request_id text PRIMARY KEY,
  manifest_id uuid NOT NULL
);

REVOKE ALL ON TABLE raw.acquisition_retention_permit FROM PUBLIC, anon, authenticated, court_context_ingest, court_context_retention;
GRANT SELECT, INSERT, DELETE ON TABLE raw.acquisition_retention_permit TO court_context_retention_definer;

GRANT USAGE ON SCHEMA raw, display TO court_context_retention_definer;
-- UPDATE is the privilege PostgreSQL requires for SELECT FOR UPDATE.
-- The function does not issue an UPDATE statement.
GRANT SELECT, UPDATE, DELETE ON TABLE raw.acquisition_requests TO court_context_retention_definer;
GRANT SELECT ON TABLE display.scoreboard_games TO court_context_retention_definer;
GRANT SELECT ON TABLE display.scoreboard_collector_state TO court_context_retention_definer;
GRANT SELECT ON TABLE display.scoreboard_game_odds TO court_context_retention_definer;
GRANT SELECT ON TABLE display.scoreboard_odds_state TO court_context_retention_definer;

CREATE OR REPLACE FUNCTION raw.acquisition_requests_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $guard$
BEGIN
  IF tg_op = 'DELETE' THEN
    IF current_user IS DISTINCT FROM 'court_context_retention_definer' THEN
      RAISE EXCEPTION 'raw.acquisition_requests is append-only (delete of %)', old.request_id;
    END IF;
    DELETE FROM raw.acquisition_retention_permit AS permit
    WHERE permit.request_id = old.request_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'raw.acquisition_requests is append-only (delete of %)', old.request_id;
    END IF;
    RETURN old;
  END IF;

  IF (new.request_id, new.pull_run_id, new.provider, new.league, new.endpoint_family, new.endpoint_path,
      new.scope_kind, new.scope_id, new.season, new.season_type_requested, new.page_index, new.attempt,
      new.parent_request_id, new.controller_enqueued_at, new.request_started_at, new.response_received_at,
      new.body_completed_at, new.http_status, new.transport_error, new.body_sha256, new.body_bytes,
      new.collector_name, new.collector_version, new.created_at)
     IS DISTINCT FROM
     (old.request_id, old.pull_run_id, old.provider, old.league, old.endpoint_family, old.endpoint_path,
      old.scope_kind, old.scope_id, old.season, old.season_type_requested, old.page_index, old.attempt,
      old.parent_request_id, old.controller_enqueued_at, old.request_started_at, old.response_received_at,
      old.body_completed_at, old.http_status, old.transport_error, old.body_sha256, old.body_bytes,
      old.collector_name, old.collector_version, old.created_at) THEN
    RAISE EXCEPTION 'raw.acquisition_requests evidence columns are write-once (request %)', old.request_id;
  END IF;

  IF new.archive_status IS DISTINCT FROM old.archive_status THEN
    IF old.archive_status IN ('archived', 'immutability_conflict') THEN
      RAISE EXCEPTION 'archive_status % is terminal for request %', old.archive_status, old.request_id;
    END IF;
    IF new.archive_status = 'pending' THEN
      RAISE EXCEPTION 'archive_status cannot return to pending (request %)', old.request_id;
    END IF;
    IF NOT ((old.archive_status = 'pending'
             AND new.archive_status IN ('archived', 'archive_failed', 'immutability_conflict'))
         OR (old.archive_status = 'archive_failed'
             AND new.archive_status IN ('archived', 'immutability_conflict'))) THEN
      RAISE EXCEPTION 'archive_status transition % -> % is not allowed (request %)',
        old.archive_status, new.archive_status, old.request_id;
    END IF;
  END IF;

  IF old.s3_key IS NOT NULL AND new.s3_key IS DISTINCT FROM old.s3_key THEN
    RAISE EXCEPTION 's3_key is write-once (request %)', old.request_id;
  END IF;
  IF old.envelope_sha256 IS NOT NULL AND new.envelope_sha256 IS DISTINCT FROM old.envelope_sha256 THEN
    RAISE EXCEPTION 'envelope_sha256 is write-once (request %)', old.request_id;
  END IF;
  IF old.archived_at IS NOT NULL AND new.archived_at IS DISTINCT FROM old.archived_at THEN
    RAISE EXCEPTION 'archived_at is write-once (request %)', old.request_id;
  END IF;

  IF old.archive_status IN ('archived', 'immutability_conflict')
     AND (new.s3_key, new.envelope_sha256, new.archived_at)
         IS DISTINCT FROM (old.s3_key, old.envelope_sha256, old.archived_at) THEN
    RAISE EXCEPTION 'archive evidence is immutable once archive_status is % (request %)',
      old.archive_status, old.request_id;
  END IF;

  RETURN new;
END;
$guard$;

CREATE OR REPLACE FUNCTION raw.expire_acquisition_requests(manifest jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  item jsonb;
  ids text[];
  n integer;
  created_at timestamptz;
  expires_at timestamptz;
  manifest_id uuid;
  row raw.acquisition_requests%ROWTYPE;
  rid text;
  ts_format constant text := 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';
BEGIN
  IF manifest IS NULL
     OR manifest->>'schema_version' IS DISTINCT FROM 'acq-retention-manifest.v1'
     OR manifest->>'scope' IS DISTINCT FROM 'raw.acquisition_requests'
     OR manifest->>'max_batch' IS DISTINCT FROM '25' THEN
    RAISE EXCEPTION 'manifest_rejected';
  END IF;

  BEGIN
    manifest_id := (manifest->>'manifest_id')::uuid;
    created_at := (manifest->>'created_at')::timestamptz;
    expires_at := (manifest->>'expires_at')::timestamptz;
  EXCEPTION
    WHEN invalid_text_representation OR datetime_field_overflow THEN
      RAISE EXCEPTION 'manifest_rejected';
  END;

  IF manifest_id IS NULL OR created_at IS NULL OR expires_at IS NULL
     OR created_at > statement_timestamp() + interval '5 seconds'
     OR expires_at <= statement_timestamp()
     OR expires_at > created_at + interval '15 minutes' THEN
    RAISE EXCEPTION 'manifest_expired';
  END IF;

  IF jsonb_typeof(manifest->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'manifest_rejected';
  END IF;
  n := jsonb_array_length(manifest->'items');
  IF n IS NULL OR n < 1 OR n > 25 THEN
    RAISE EXCEPTION 'batch_limit_exceeded';
  END IF;

  SELECT array_agg(element.value->>'request_id' ORDER BY element.value->>'request_id')
    INTO ids
  FROM jsonb_array_elements(manifest->'items') AS element(value);
  IF ids IS NULL
     OR array_length(ids, 1) IS DISTINCT FROM n
     OR EXISTS (SELECT 1 FROM unnest(ids) AS id WHERE id IS NULL OR id = '')
     OR (SELECT count(DISTINCT id) FROM unnest(ids) AS id) IS DISTINCT FROM n THEN
    RAISE EXCEPTION 'manifest_rejected';
  END IF;

  -- ids is already ordered. Lock in that order so two batches cannot deadlock.
  FOREACH rid IN ARRAY ids LOOP
    SELECT * INTO row
    FROM raw.acquisition_requests
    WHERE request_id = rid
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'candidate_changed';
    END IF;
  END LOOP;

  FOR item IN
    SELECT element.value
    FROM jsonb_array_elements(manifest->'items') AS element(value)
    ORDER BY element.value->>'request_id'
  LOOP
    rid := item->>'request_id';
    SELECT * INTO row FROM raw.acquisition_requests WHERE request_id = rid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'candidate_changed';
    END IF;
    IF row.request_started_at >= statement_timestamp() - interval '14 days' THEN
      RAISE EXCEPTION 'retention_window';
    END IF;
    IF row.archive_status IS DISTINCT FROM 'archived' OR row.parse_ok IS NOT TRUE THEN
      RAISE EXCEPTION 'incomplete_metadata';
    END IF;
    IF row.s3_key IS NULL OR row.envelope_sha256 IS NULL OR row.archived_at IS NULL THEN
      RAISE EXCEPTION 'incomplete_metadata';
    END IF;
    IF row.http_status IS NOT NULL AND row.body_sha256 IS NULL THEN
      RAISE EXCEPTION 'incomplete_metadata';
    END IF;
    IF (item->>'application_references_clear')::boolean IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'application_reference';
    END IF;
    IF (item->>'reconciliation_pending')::boolean IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'reconciliation_pending';
    END IF;
    IF to_char(row.request_started_at AT TIME ZONE 'UTC', ts_format) IS DISTINCT FROM item->>'request_started_at'
       OR to_char(row.archived_at AT TIME ZONE 'UTC', ts_format) IS DISTINCT FROM item->>'archived_at'
       OR to_char(row.created_at AT TIME ZONE 'UTC', ts_format) IS DISTINCT FROM item->>'created_at'
       OR to_char(row.response_received_at AT TIME ZONE 'UTC', ts_format) IS DISTINCT FROM item->>'response_received_at'
       OR to_char(row.body_completed_at AT TIME ZONE 'UTC', ts_format) IS DISTINCT FROM item->>'body_completed_at'
       OR to_char(row.controller_enqueued_at AT TIME ZONE 'UTC', ts_format) IS DISTINCT FROM item->>'controller_enqueued_at'
       OR row.pull_run_id IS DISTINCT FROM item->>'pull_run_id'
       OR row.parent_request_id IS DISTINCT FROM item->>'parent_request_id'
       OR row.provider IS DISTINCT FROM item->>'provider'
       OR row.league IS DISTINCT FROM item->>'league'
       OR row.endpoint_family IS DISTINCT FROM item->>'endpoint_family'
       OR row.endpoint_path IS DISTINCT FROM item->>'endpoint_path'
       OR row.scope_kind IS DISTINCT FROM item->>'scope_kind'
       OR row.scope_id IS DISTINCT FROM item->>'scope_id'
       OR row.season IS DISTINCT FROM (item->>'season')::integer
       OR row.season_type_requested IS DISTINCT FROM item->>'season_type_requested'
       OR row.page_index IS DISTINCT FROM (item->>'page_index')::integer
       OR row.attempt IS DISTINCT FROM (item->>'attempt')::integer
       OR row.http_status IS DISTINCT FROM (item->>'http_status')::integer
       OR row.transport_error IS DISTINCT FROM item->>'transport_error'
       OR row.parse_error IS DISTINCT FROM item->>'parse_error'
       OR row.archive_status IS DISTINCT FROM item->>'archive_status'
       OR row.archive_error IS DISTINCT FROM item->>'archive_error'
       OR row.s3_key IS DISTINCT FROM item->>'s3_key'
       OR row.body_sha256 IS DISTINCT FROM item->>'body_sha256'
       OR row.body_bytes::text IS DISTINCT FROM item->>'body_bytes'
       OR row.envelope_sha256 IS DISTINCT FROM item->>'envelope_sha256'
       OR row.collector_name IS DISTINCT FROM item->>'collector_name'
       OR row.collector_version IS DISTINCT FROM item->>'collector_version'
       OR row.parse_ok IS DISTINCT FROM (item->>'parse_ok')::boolean
       OR item->>'ledger_sha256' IS NULL
       OR item->>'cold_key' IS NULL
       OR item->>'cold_sha256' IS NULL THEN
      RAISE EXCEPTION 'candidate_changed';
    END IF;

    IF EXISTS (
      SELECT 1 FROM display.scoreboard_games AS game
      WHERE game.games_request_id = rid OR game.box_request_id = rid
    ) OR EXISTS (
      SELECT 1 FROM display.scoreboard_collector_state AS state
      WHERE state.last_games_request_id = rid
    ) OR EXISTS (
      SELECT 1 FROM display.scoreboard_game_odds AS odds
      WHERE odds.request_id = rid OR odds.withdrawn_request_id = rid
    ) OR EXISTS (
      SELECT 1 FROM display.scoreboard_odds_state AS odds_state
      WHERE odds_state.last_success_request_id = rid
    ) THEN
      RAISE EXCEPTION 'foreign_key_reference';
    END IF;

    IF EXISTS (
      SELECT 1 FROM raw.acquisition_requests AS child
      WHERE child.parent_request_id = rid
    ) THEN
      RAISE EXCEPTION 'parent_reference';
    END IF;
  END LOOP;

  INSERT INTO raw.acquisition_retention_permit (request_id, manifest_id)
  SELECT id, manifest_id FROM unnest(ids) AS id;

  DELETE FROM raw.acquisition_requests WHERE request_id = ANY (ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n IS DISTINCT FROM array_length(ids, 1) THEN
    RAISE EXCEPTION 'candidate_changed';
  END IF;

  RETURN jsonb_build_object(
    'manifest_id', manifest_id,
    'deleted', to_jsonb(ids),
    'count', array_length(ids, 1)
  );
END;
$fn$;

ALTER FUNCTION raw.expire_acquisition_requests(jsonb) OWNER TO court_context_retention_definer;

REVOKE ALL ON FUNCTION raw.expire_acquisition_requests(jsonb) FROM PUBLIC, anon, authenticated, court_context_ingest;
GRANT USAGE ON SCHEMA raw, display TO court_context_retention;
GRANT CONNECT ON DATABASE postgres TO court_context_retention;
GRANT SELECT ON TABLE raw.acquisition_requests TO court_context_retention;
GRANT SELECT ON TABLE display.scoreboard_games TO court_context_retention;
GRANT SELECT ON TABLE display.scoreboard_collector_state TO court_context_retention;
GRANT SELECT ON TABLE display.scoreboard_game_odds TO court_context_retention;
GRANT SELECT ON TABLE display.scoreboard_odds_state TO court_context_retention;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw.acquisition_requests FROM court_context_retention;
REVOKE DELETE, TRUNCATE ON TABLE raw.acquisition_requests FROM court_context_ingest;
GRANT EXECUTE ON FUNCTION raw.expire_acquisition_requests(jsonb) TO court_context_retention;
