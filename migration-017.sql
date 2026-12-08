-- Optional restrictions on the existing voice executor. Absence preserves its defaults.
CREATE TABLE IF NOT EXISTS tenant_tools (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK(channel IN ('browser','phone')),
  tool_name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  PRIMARY KEY(tenant_slug,channel,tool_name)
);
