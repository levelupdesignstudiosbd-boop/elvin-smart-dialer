-- Expire unfinished sync markers older than the existing 10-minute lock window.
UPDATE public.sync_runs
SET
  finished_at = now(),
  ok = false,
  error = COALESCE(error, 'Marked stale while installing atomic sync lock.')
WHERE finished_at IS NULL
  AND started_at <= now() - interval '10 minutes';

-- Reconcile any duplicate unfinished markers left by the former check-then-insert.
-- Keep the newest marker for each sync kind.
WITH ranked AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY kind
      ORDER BY started_at DESC, id DESC
    ) AS position
  FROM public.sync_runs
  WHERE finished_at IS NULL
)
UPDATE public.sync_runs AS runs
SET
  finished_at = now(),
  ok = false,
  error = COALESCE(runs.error, 'Superseded while installing atomic sync lock.')
FROM ranked
WHERE runs.id = ranked.id
  AND ranked.position > 1;

-- Database-enforced atomic lock: only one unfinished run per kind.
CREATE UNIQUE INDEX sync_runs_one_active_per_kind_idx
ON public.sync_runs (kind)
WHERE finished_at IS NULL;
