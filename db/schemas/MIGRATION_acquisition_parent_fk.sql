-- PREPARED ONLY. Local isolated storage tests. Do not apply to production.
--
-- parent_request_id is written by a later page of the same pull
-- (lib/games/status-sync-acquisition.ts). A row lock on the parent does not
-- stop an insert that never looks at the parent. This foreign key makes the
-- child insert take a key-share lock on the parent and rejects the insert when
-- the parent row is already gone.
--
-- ON DELETE RESTRICT keeps a referenced parent from being removed.
-- The partial index supports that child lookup. Null parents are not indexed.
--
-- Do not apply this to production until game-status is deployed with
-- persistedParentRequestId and this precheck returns zero. The foreign key
-- rejects a child whose parent row is absent. It does not repair old rows.

CREATE INDEX IF NOT EXISTS acquisition_requests_parent_request_id_idx
  ON raw.acquisition_requests (parent_request_id)
  WHERE parent_request_id IS NOT NULL;

DO $$
DECLARE
  dangling integer;
BEGIN
  SELECT count(*) INTO dangling
  FROM raw.acquisition_requests AS child
  WHERE child.parent_request_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM raw.acquisition_requests AS parent
      WHERE parent.request_id = child.parent_request_id
    );
  IF dangling <> 0 THEN
    RAISE EXCEPTION 'acquisition parent migration refused: % rows reference a missing parent', dangling;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'acquisition_requests_parent_fk'
  ) THEN
    ALTER TABLE raw.acquisition_requests
      ADD CONSTRAINT acquisition_requests_parent_fk
      FOREIGN KEY (parent_request_id)
      REFERENCES raw.acquisition_requests (request_id)
      ON DELETE RESTRICT;
  END IF;
END
$$;
