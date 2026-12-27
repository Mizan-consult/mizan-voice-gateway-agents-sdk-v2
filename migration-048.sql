-- Remembered supplier terms (additive, tenant-scoped).
-- The owner states a lead time, pack size or minimum order once; the next
-- inventory plan reads it back instead of asking again. Tenant scope is the
-- first primary-key column, every read and write filters on it, and a row is
-- deleted with its tenant. No existing table is altered, moved or rewritten.
CREATE TABLE IF NOT EXISTS inventory_vendor_terms (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  vendor_key TEXT NOT NULL,
  vendor_name TEXT NOT NULL,
  lead_time_days INTEGER,
  pack_size INTEGER,
  moq_units INTEGER,
  moq_amount_egp REAL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (tenant_slug, vendor_key)
);
CREATE INDEX IF NOT EXISTS idx_inventory_vendor_terms_tenant
  ON inventory_vendor_terms(tenant_slug, updated_at DESC);
