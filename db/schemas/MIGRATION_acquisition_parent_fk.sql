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
-- Do not apply this to production until every writer stores the parent row
-- before a later attempt records its id. The game-status loop currently sets
-- parent_request_id even when envelope construction failed and no row was inserted.

CREATE INDEX IF NOT EXISTS acquisition_requests_parent_request_id_idx
  ON raw.acquisition_requests (parent_request_id)
  WHERE parent_request_id IS NOT NULL;

DO $$
BEGIN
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
