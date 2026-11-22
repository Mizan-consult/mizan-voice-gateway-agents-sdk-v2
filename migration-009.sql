CREATE TABLE IF NOT EXISTS company_settings (
 tenant_slug TEXT PRIMARY KEY REFERENCES tenants(slug) ON DELETE CASCADE,
 scheduled INTEGER NOT NULL DEFAULT 0,
 page_id TEXT UNIQUE,
 page_name TEXT,
 token_enc TEXT
);
CREATE TABLE IF NOT EXISTS company_tasks (
 id TEXT PRIMARY KEY,
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 workspace_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
 parent_id TEXT UNIQUE,
 role TEXT NOT NULL,
 brief TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'queued',
 result TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 touched INTEGER NOT NULL DEFAULT (unixepoch()),
 reviewed_by TEXT,
 delivery_id TEXT
);
CREATE INDEX IF NOT EXISTS company_pending ON company_tasks(state,created_at);
CREATE INDEX IF NOT EXISTS company_recent ON company_tasks(tenant_slug,created_at DESC);
CREATE TABLE IF NOT EXISTS company_audit (
 seq INTEGER PRIMARY KEY,
 task_id TEXT NOT NULL,
 tenant_slug TEXT NOT NULL,
 state TEXT NOT NULL,
 actor TEXT,
 at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TRIGGER IF NOT EXISTS company_created AFTER INSERT ON company_tasks BEGIN
 INSERT INTO company_audit(task_id,tenant_slug,state) VALUES(NEW.id,NEW.tenant_slug,NEW.state);
END;
CREATE TRIGGER IF NOT EXISTS company_transition AFTER UPDATE OF state ON company_tasks WHEN OLD.state<>NEW.state BEGIN
 INSERT INTO company_audit(task_id,tenant_slug,state,actor) VALUES(NEW.id,NEW.tenant_slug,NEW.state,CASE WHEN NEW.state IN ('approved','rejected') THEN NEW.reviewed_by END);
END;
CREATE TRIGGER IF NOT EXISTS company_audit_update BEFORE UPDATE ON company_audit BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER IF NOT EXISTS company_audit_delete BEFORE DELETE ON company_audit BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TABLE IF NOT EXISTS company_manual_versions (
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 name TEXT NOT NULL,
 revision INTEGER NOT NULL,
 body TEXT NOT NULL,
 author TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 PRIMARY KEY(tenant_slug,name,revision)
);
