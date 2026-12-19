-- Owner-facing diagnosis for a failed or blocked company task.
-- One short Arabic sentence, written by the Worker itself: no stack traces,
-- no provider internals. The raw error stays in the Worker logs.
ALTER TABLE company_tasks ADD COLUMN failure_detail TEXT;
