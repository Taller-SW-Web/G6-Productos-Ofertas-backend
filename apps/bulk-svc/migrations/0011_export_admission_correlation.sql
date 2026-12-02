BEGIN;

ALTER TABLE bulk.export_jobs
  ADD COLUMN IF NOT EXISTS correlation_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS uq_export_jobs_owner_correlation
  ON bulk.export_jobs (owner_sub, correlation_id);

COMMIT;
