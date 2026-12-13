-- Central Mizan identity links (AI Hub -> Voice).
-- Commercial tenant ids never equal Voice slugs: the mapping is explicit and
-- server-side, and accounts are linked only by verified ownership.

CREATE TABLE IF NOT EXISTS hub_tenant_links (
    hub_tenant_id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_hub_tenant_links_slug ON hub_tenant_links(tenant_slug);

CREATE TABLE IF NOT EXISTS hub_account_links (
    hub_account_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES portal_users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_hub_account_links_user ON hub_account_links(user_id);
