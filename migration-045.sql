CREATE TABLE IF NOT EXISTS payroll_rate_tables (
    tenant_slug TEXT NOT NULL,
    version TEXT NOT NULL,
    effective_from TEXT NOT NULL,
    effective_to TEXT,
    table_json TEXT NOT NULL,
    source_url TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (tenant_slug, version)
  );

CREATE TABLE IF NOT EXISTS payroll_employees (
    tenant_slug TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    name TEXT NOT NULL,
    monthly_salary_minor INTEGER,
    allowances_minor INTEGER NOT NULL DEFAULT 0,
    bonus_minor INTEGER NOT NULL DEFAULT 0,
    hourly_rate_minor INTEGER,
    insurable_wage_minor INTEGER,
    other_deductions_minor INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (tenant_slug, employee_id)
  );

CREATE TABLE IF NOT EXISTS payroll_shifts (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    work_date TEXT NOT NULL,
    clock_in TEXT,
    clock_out TEXT,
    break_minutes INTEGER NOT NULL DEFAULT 0
  );

CREATE TABLE IF NOT EXISTS payroll_runs (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    pay_date TEXT NOT NULL,
    rate_table_version TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
    state TEXT NOT NULL DEFAULT 'pending_approval'
      CHECK (state IN ('pending_approval','approved','rejected')),
    totals_json TEXT NOT NULL,
    run_json TEXT NOT NULL,
    created_by TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    decided_by TEXT,
    decided_at INTEGER,
    decision_note TEXT
  );

CREATE TABLE IF NOT EXISTS payroll_run_lines (
    run_id TEXT NOT NULL,
    tenant_slug TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    name TEXT NOT NULL,
    gross_minor INTEGER,
    employee_si_minor INTEGER,
    employer_si_minor INTEGER,
    tax_minor INTEGER,
    other_deductions_minor INTEGER,
    net_minor INTEGER,
    flags_json TEXT NOT NULL,
    PRIMARY KEY (run_id, employee_id)
  );

CREATE INDEX IF NOT EXISTS payroll_runs_tenant ON payroll_runs(tenant_slug, created_at DESC);

CREATE INDEX IF NOT EXISTS payroll_shifts_tenant ON payroll_shifts(tenant_slug, work_date, employee_id);
