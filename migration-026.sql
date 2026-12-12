-- Allow more than one delegated child per company task while keeping the
-- parent chain tenant-scoped.
--
-- SQLite cannot drop the inline UNIQUE constraint on company_tasks.parent_id,
-- so the table is rebuilt with the same columns, defaults and tenant foreign
-- key. Existing rows are copied unchanged; company_audit is untouched.
-- The workspace_id default and the failure_code check mirror migrations 009
-- and 010 exactly.

CREATE TABLE company_tasks_rebuilt (
 id TEXT PRIMARY KEY,
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 workspace_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
 parent_id TEXT,
 role TEXT NOT NULL,
 brief TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'queued',
 result TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 touched INTEGER NOT NULL DEFAULT (unixepoch()),
 reviewed_by TEXT,
 delivery_id TEXT,
 failure_code TEXT CHECK (
  failure_code IN ('executor_unconfigured', 'execution_failed', 'empty_result',
                   'execution_timeout', 'delivery_unknown')
 )
);

INSERT INTO company_tasks_rebuilt
 (id,tenant_slug,workspace_id,parent_id,role,brief,state,result,created_at,touched,reviewed_by,delivery_id,failure_code)
 SELECT id,tenant_slug,workspace_id,parent_id,role,brief,state,result,created_at,touched,reviewed_by,delivery_id,failure_code
 FROM company_tasks;

DROP TABLE company_tasks;
ALTER TABLE company_tasks_rebuilt RENAME TO company_tasks;

CREATE INDEX IF NOT EXISTS company_pending ON company_tasks(state,created_at);
CREATE INDEX IF NOT EXISTS company_recent ON company_tasks(tenant_slug,created_at DESC);
CREATE INDEX IF NOT EXISTS company_task_parent ON company_tasks(tenant_slug,parent_id);

CREATE TRIGGER IF NOT EXISTS company_created AFTER INSERT ON company_tasks BEGIN
 INSERT INTO company_audit(task_id,tenant_slug,state) VALUES(NEW.id,NEW.tenant_slug,NEW.state);
END;
CREATE TRIGGER IF NOT EXISTS company_transition AFTER UPDATE OF state ON company_tasks WHEN OLD.state<>NEW.state BEGIN
 INSERT INTO company_audit(task_id,tenant_slug,state,actor) VALUES(NEW.id,NEW.tenant_slug,NEW.state,CASE WHEN NEW.state IN ('approved','rejected') THEN NEW.reviewed_by END);
END;

-- Application validation is not the only guard: a parent link can never cross
-- a tenant boundary, on insert or on a later parent change.
CREATE TRIGGER IF NOT EXISTS company_task_parent_tenant_insert BEFORE INSERT ON company_tasks
 WHEN NEW.parent_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM company_tasks WHERE id=NEW.parent_id AND tenant_slug=NEW.tenant_slug)
 BEGIN SELECT RAISE(ABORT,'parent tenant mismatch'); END;
CREATE TRIGGER IF NOT EXISTS company_task_parent_tenant_update BEFORE UPDATE OF parent_id ON company_tasks
 WHEN NEW.parent_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM company_tasks WHERE id=NEW.parent_id AND tenant_slug=NEW.tenant_slug)
 BEGIN SELECT RAISE(ABORT,'parent tenant mismatch'); END;
