-- Owner-reviewed Billing resource grants. No tenant-supplied IDs become authorization.
-- Empty by design: do not infer existing mappings or enable live Billing on migration.
CREATE TABLE IF NOT EXISTS zoho_billing_customer_scopes (
 region TEXT NOT NULL,
 organization_id TEXT NOT NULL,
 customer_id TEXT NOT NULL,
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 connection_revision TEXT NOT NULL,
 PRIMARY KEY(region,organization_id,customer_id)
);
CREATE TABLE IF NOT EXISTS zoho_billing_item_scopes (
 region TEXT NOT NULL,
 organization_id TEXT NOT NULL,
 item_code TEXT NOT NULL,
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 connection_revision TEXT NOT NULL,
 PRIMARY KEY(region,organization_id,item_code,tenant_slug)
);
