-- Commercial Voice entitlements (Mizan unified contract v1).
-- Revisions are monotonic per tenant/product; the latest revision is the only
-- authority. Limits live in JSON so the contract can add limit names without
-- a schema change; *missing limits mean no access*, never unlimited access.
-- The full validated document is kept for audit.

CREATE TABLE IF NOT EXISTS tenant_entitlements (
    tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
    tenant_id TEXT NOT NULL,                        -- opaque commercial tenant id (AI Hub)
    product TEXT NOT NULL CHECK (product IN ('voice','os','ai_hub')),
    plan_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    state TEXT NOT NULL CHECK (state IN ('pending','active','suspended','expired','revoked')),
    valid_from TEXT NOT NULL,
    valid_until TEXT,
    limits_json TEXT NOT NULL,                      -- {"voice_seconds":90000,"concurrent_calls":2,...}
    features_json TEXT NOT NULL,                    -- ["..."] granted feature ids
    entitlement_json TEXT NOT NULL,                 -- the validated v1 document
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (tenant_slug, product, revision)
);
CREATE INDEX IF NOT EXISTS idx_entitlements_latest ON tenant_entitlements(tenant_slug, product, revision DESC);
