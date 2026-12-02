-- Fence a retention deletion on the current lease.
-- The check locks the single progress row in the caller's transaction.
-- An expired or replaced token raises, and the caller rolls the deletion back.
-- This statement does not delete acquisition requests.

CREATE OR REPLACE FUNCTION raw.assert_acquisition_retention_lease(token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  IF token IS NULL OR length(token) = 0 OR length(token) > 80 THEN
    RAISE EXCEPTION 'retention cursor lease does not match';
  END IF;

  PERFORM 1
  FROM raw.acquisition_retention_progress AS progress
  WHERE progress.id = 1
    AND progress.lease_token = token
    AND progress.lease_until > pg_catalog.clock_timestamp()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'retention cursor lease does not match';
  END IF;
END;
$fn$;

REVOKE ALL ON FUNCTION raw.assert_acquisition_retention_lease(text) FROM PUBLIC, anon, authenticated, court_context_ingest;
GRANT EXECUTE ON FUNCTION raw.assert_acquisition_retention_lease(text) TO court_context_retention;

ALTER FUNCTION raw.assert_acquisition_retention_lease(text) OWNER TO court_context_retention_definer;
