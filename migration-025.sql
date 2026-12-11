-- Native Mizan business management layer (additive).
-- Extends existing ledgers (client_queries, crm_contacts_secure, quote_requests,
-- call_sessions). No data is moved or deleted. Every row is tenant-scoped;
-- customer linkage uses the same opaque key domain as crm_contacts_secure
-- (phone_key) so a customer profile joins calls, requests and CRM contacts
-- without storing raw phone numbers in plaintext columns.

-- One row per (tenant, customer): the organized customer profile.
CREATE TABLE IF NOT EXISTS business_customers (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  phone_key TEXT NOT NULL,
  display_name_enc TEXT,
  organization TEXT,
  source TEXT NOT NULL DEFAULT 'voice',
  first_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (tenant_slug, phone_key)
);

-- Sales opportunities: one legitimate business action per row, stable identity,
-- explicit stage, durable execution evidence (source request/session).
CREATE TABLE IF NOT EXISTS business_opportunities (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  phone_key TEXT,
  title TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'new' CHECK(stage IN ('new','qualified','quotation','negotiation','won','lost','on_hold')),
  value_egp INTEGER,
  source_kind TEXT NOT NULL DEFAULT 'request' CHECK(source_kind IN ('request','quote','manual','chat')),
  source_id TEXT,
  session_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed_won','closed_lost','cancelled')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_business_opportunities_tenant ON business_opportunities(tenant_slug, stage, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_business_opportunities_customer ON business_opportunities(tenant_slug, phone_key);

-- Follow-up tasks owned by the tenant team (not conversation turns).
CREATE TABLE IF NOT EXISTS business_tasks (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  phone_key TEXT,
  title TEXT NOT NULL,
  details TEXT,
  due_at INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','done','cancelled')),
  assignee TEXT,
  source_kind TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('request','opportunity','manual','chat','call')),
  source_id TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_business_tasks_due ON business_tasks(tenant_slug, status, due_at);

-- Documents/reports produced for a customer or request. Content stays in the
-- owning system (report_files / quote_requests); this is the index row.
CREATE TABLE IF NOT EXISTS business_documents (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  phone_key TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('report','quotation','invoice_ref','attachment','note')),
  title TEXT NOT NULL,
  reference TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_business_documents_tenant ON business_documents(tenant_slug, created_at DESC);

-- Link a public quote request to the native request/customer it produced,
-- so website and voice intakes converge on one business record.
-- Each ADD COLUMN is a separate statement; if a prior partial run added one
-- of these, re-running fails on that statement — drop the duplicate lines.
-- tenant_slug on quote_requests is the Mizan HQ tenant that owns the public
-- intake (submitQuote writes it implicitly by operating under mizan-hq).
ALTER TABLE quote_requests ADD COLUMN client_query_id TEXT;
ALTER TABLE quote_requests ADD COLUMN phone_key TEXT;
ALTER TABLE quote_requests ADD COLUMN tenant_slug TEXT NOT NULL DEFAULT 'mizan-hq';
CREATE INDEX IF NOT EXISTS idx_quote_requests_customer ON quote_requests(tenant_slug, phone_key);
ALTER TABLE client_queries ADD COLUMN phone_key TEXT;
ALTER TABLE client_queries ADD COLUMN session_id TEXT;
ALTER TABLE client_queries ADD COLUMN kind TEXT NOT NULL DEFAULT 'request';
CREATE INDEX IF NOT EXISTS idx_client_queries_customer ON client_queries(tenant_id, phone_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_client_queries_session ON client_queries(tenant_id, session_id);
