-- Observability event tables for production operations visibility.
-- All tables are additive; no existing columns are changed.
-- No caller identifiers, transcripts, or PII are stored here.
-- PII redaction events store only counts and redaction category names.

-- Provider health: success/failure/latency per provider per tenant.
CREATE TABLE IF NOT EXISTS provider_health_events (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    provider TEXT NOT NULL,              -- 'deepgram' | 'workers-ai' | 'openrouter' | 'google-tts' | 'gradium' | 'elevenlabs' | 'zoho' | 'calcom'
    operation TEXT NOT NULL,             -- 'stt' | 'llm' | 'tts' | 'action' | 'booking'
    success INTEGER NOT NULL DEFAULT 0,  -- 1 if the call succeeded
    latency_ms INTEGER,                  -- provider call latency in ms
    error_code TEXT,                     -- bounded error code, no message text
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_provider_health_tenant ON provider_health_events(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_health_provider ON provider_health_events(provider, created_at DESC);

-- Retry events: every retry attempt for background jobs and external actions.
CREATE TABLE IF NOT EXISTS retry_events (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    job_type TEXT NOT NULL,              -- 'call_background' | 'customer_message' | 'external_action' | 'voice_outbox'
    attempt INTEGER NOT NULL,            -- attempt number (1-based)
    max_attempts INTEGER NOT NULL,       -- configured max
    exhausted INTEGER NOT NULL DEFAULT 0, -- 1 if this was the final attempt
    error_code TEXT,                     -- bounded error code
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_retry_events_tenant ON retry_events(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_retry_events_exhausted ON retry_events(tenant_slug, exhausted, created_at DESC);

-- Dead-lettered tasks: messages that exceeded all retries and were not delivered.
CREATE TABLE IF NOT EXISTS dead_letter_events (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    job_type TEXT NOT NULL,
    reason TEXT NOT NULL,                -- bounded reason string
    last_error_code TEXT,
    total_attempts INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_dead_letter_tenant ON dead_letter_events(tenant_slug, created_at DESC);

-- PII redaction events: counts of redaction by category, no content stored.
CREATE TABLE IF NOT EXISTS pii_redaction_events (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    category TEXT NOT NULL,              -- 'mobile' | 'email' | 'national_id' | 'passport' | 'iban' | 'card' | 'landline' | 'international_phone'
    count INTEGER NOT NULL DEFAULT 1,    -- number of redactions in this batch
    context TEXT NOT NULL,               -- 'call_transcript' | 'log' | 'trace' | 'tool_input' | 'external_action'
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pii_redaction_tenant ON pii_redaction_events(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pii_redaction_category ON pii_redaction_events(category, created_at DESC);

-- Concurrency saturation: concurrent call counts per tenant over time.
CREATE TABLE IF NOT EXISTS concurrency_events (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    concurrent_calls INTEGER NOT NULL,   -- observed concurrent call count at sample time
    limit_calls INTEGER NOT NULL,        -- configured concurrent call limit for the tenant
    saturated INTEGER NOT NULL DEFAULT 0, -- 1 if at or over limit
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_concurrency_tenant ON concurrency_events(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_concurrency_saturated ON concurrency_events(tenant_slug, saturated, created_at DESC);

-- Rate limit events: per-tenant rate limit hits by endpoint.
CREATE TABLE IF NOT EXISTS rate_limit_events (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    endpoint TEXT NOT NULL,              -- 'voice_ws' | 'portal_api' | 'llm' | 'tool' | 'webhook'
    limit_type TEXT NOT NULL,            -- 'concurrent' | 'hourly' | 'daily' | 'llm_tokens' | 'tool_invocations'
    blocked INTEGER NOT NULL DEFAULT 1,  -- 1 if the request was blocked
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_tenant ON rate_limit_events(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rate_limit_endpoint ON rate_limit_events(endpoint, created_at DESC);

-- Tool execution events: success/failure per tool per tenant.
CREATE TABLE IF NOT EXISTS tool_execution_events (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    tool_name TEXT NOT NULL,             -- 'perform_action' | 'update_slots' | 'transfer_to_human' | 'end_call' | 'open_contact_form'
    success INTEGER NOT NULL DEFAULT 0,  -- 1 if the tool succeeded
    error_code TEXT,                     -- bounded error code
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tool_execution_tenant ON tool_execution_events(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_execution_tool ON tool_execution_events(tool_name, created_at DESC);

-- Per-tenant LLM and tool rate log tables (rolling windows for rate limiting).
CREATE TABLE IF NOT EXISTS llm_rate_log (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    tenant_slug TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_llm_rate_log_tenant ON llm_rate_log(tenant_slug, created_at DESC);
CREATE TABLE IF NOT EXISTS tool_rate_log (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    tenant_slug TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tool_rate_log_tenant ON tool_rate_log(tenant_slug, created_at DESC);

-- Retention: purge observability events older than 90 days by default.
-- Controlled via OBSERVABILITY_RETENTION_DAYS env var (default 90).
CREATE INDEX IF NOT EXISTS idx_observability_cleanup ON provider_health_events(created_at);
CREATE INDEX IF NOT EXISTS idx_observability_cleanup_retry ON retry_events(created_at);
CREATE INDEX IF NOT EXISTS idx_observability_cleanup_dlq ON dead_letter_events(created_at);
CREATE INDEX IF NOT EXISTS idx_observability_cleanup_pii ON pii_redaction_events(created_at);
CREATE INDEX IF NOT EXISTS idx_observability_cleanup_concurrency ON concurrency_events(created_at);
CREATE INDEX IF NOT EXISTS idx_observability_cleanup_ratelimit ON rate_limit_events(created_at);
CREATE INDEX IF NOT EXISTS idx_observability_cleanup_tool ON tool_execution_events(created_at);
