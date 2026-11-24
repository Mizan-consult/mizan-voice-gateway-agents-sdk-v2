ALTER TABLE company_tasks ADD COLUMN failure_code TEXT CHECK (
  failure_code IN ('executor_unconfigured', 'execution_failed', 'empty_result',
                   'execution_timeout', 'delivery_unknown')
);
