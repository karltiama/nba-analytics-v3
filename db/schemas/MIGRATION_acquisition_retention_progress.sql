-- One retention scan cursor and one lease.
-- court_context_retention cannot update the row. It can only call the three functions.
-- A null cursor is the oldest keyset position. Wrapping writes null so blocked
-- rows are reconsidered. This statement does not delete acquisition requests.

CREATE TABLE IF NOT EXISTS raw.acquisition_retention_progress (
  id smallint PRIMARY KEY CHECK (id = 1),
  cursor_started_at text,
  cursor_request_id text,
  lease_token text,
  lease_owner text,
  lease_until timestamptz,
  CONSTRAINT acquisition_retention_progress_cursor_pair CHECK (
    (cursor_started_at IS NULL AND cursor_request_id IS NULL)
    OR (cursor_started_at IS NOT NULL AND cursor_request_id IS NOT NULL)
  )
);

INSERT INTO raw.acquisition_retention_progress (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

REVOKE ALL ON TABLE raw.acquisition_retention_progress FROM PUBLIC, anon, authenticated, court_context_ingest, court_context_retention;
GRANT SELECT, UPDATE ON TABLE raw.acquisition_retention_progress TO court_context_retention_definer;

CREATE OR REPLACE FUNCTION raw.claim_acquisition_retention_progress(owner text, ttl_ms integer)
RETURNS TABLE (claimed boolean, lease_token text, cursor_started_at text, cursor_request_id text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  token text;
BEGIN
  IF owner IS NULL OR length(owner) = 0 OR length(owner) > 80 THEN
    RAISE EXCEPTION 'retention cursor owner is invalid';
  END IF;
  IF ttl_ms IS NULL OR ttl_ms < 1000 OR ttl_ms > 30000 THEN
    RAISE EXCEPTION 'retention cursor lease is invalid';
  END IF;

  UPDATE raw.acquisition_retention_progress AS progress
  SET lease_token = 'lease-' || pg_catalog.gen_random_uuid()::text,
      lease_owner = owner,
      lease_until = pg_catalog.clock_timestamp() + (ttl_ms * interval '1 millisecond')
  WHERE progress.id = 1
    AND (progress.lease_until IS NULL OR progress.lease_until <= pg_catalog.clock_timestamp())
  RETURNING progress.lease_token, progress.cursor_started_at, progress.cursor_request_id
  INTO token, cursor_started_at, cursor_request_id;

  claimed := token IS NOT NULL;
  lease_token := token;
  RETURN NEXT;
END;
$fn$;

CREATE OR REPLACE FUNCTION raw.commit_acquisition_retention_progress(
  token text,
  next_started_at text,
  next_request_id text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  updated integer;
BEGIN
  IF (next_started_at IS NULL) IS DISTINCT FROM (next_request_id IS NULL) THEN
    RAISE EXCEPTION 'retention cursor pair is invalid';
  END IF;
  UPDATE raw.acquisition_retention_progress AS progress
  SET cursor_started_at = next_started_at,
      cursor_request_id = next_request_id
  WHERE progress.id = 1
    AND progress.lease_token = token
    AND progress.lease_until > pg_catalog.clock_timestamp();
  GET DIAGNOSTICS updated = ROW_COUNT;
  IF updated IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'retention cursor lease does not match';
  END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION raw.release_acquisition_retention_progress(token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  UPDATE raw.acquisition_retention_progress AS progress
  SET lease_token = NULL,
      lease_owner = NULL,
      lease_until = NULL
  WHERE progress.id = 1
    AND progress.lease_token = token;
END;
$fn$;

REVOKE ALL ON FUNCTION raw.claim_acquisition_retention_progress(text, integer) FROM PUBLIC, anon, authenticated, court_context_ingest;
REVOKE ALL ON FUNCTION raw.commit_acquisition_retention_progress(text, text, text) FROM PUBLIC, anon, authenticated, court_context_ingest;
REVOKE ALL ON FUNCTION raw.release_acquisition_retention_progress(text) FROM PUBLIC, anon, authenticated, court_context_ingest;
GRANT EXECUTE ON FUNCTION raw.claim_acquisition_retention_progress(text, integer) TO court_context_retention;
GRANT EXECUTE ON FUNCTION raw.commit_acquisition_retention_progress(text, text, text) TO court_context_retention;
GRANT EXECUTE ON FUNCTION raw.release_acquisition_retention_progress(text) TO court_context_retention;

ALTER FUNCTION raw.claim_acquisition_retention_progress(text, integer) OWNER TO court_context_retention_definer;
ALTER FUNCTION raw.commit_acquisition_retention_progress(text, text, text) OWNER TO court_context_retention_definer;
ALTER FUNCTION raw.release_acquisition_retention_progress(text) OWNER TO court_context_retention_definer;
