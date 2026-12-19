-- Memory governance for workspace_memory (migration-034):
--   * classification (conversation state, task context, explicit/inferred
--     preference, long-term, tenant knowledge, platform policy),
--   * retention class and category-based expiry,
--   * revision/contradiction metadata,
--   * append-only revision metadata (hashes only, never content),
--   * verifiable deletion receipts that distinguish completed deletion from
--     pending backup expiry.
-- Additive only; existing rows keep working and are classified by scope.

ALTER TABLE workspace_memory ADD COLUMN memory_class TEXT NOT NULL DEFAULT 'long_term';
ALTER TABLE workspace_memory ADD COLUMN retention_class TEXT NOT NULL DEFAULT 'durable';
ALTER TABLE workspace_memory ADD COLUMN memory_key TEXT;
ALTER TABLE workspace_memory ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE workspace_memory ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE workspace_memory ADD COLUMN supersedes_id TEXT;
ALTER TABLE workspace_memory ADD COLUMN superseded_by TEXT;
ALTER TABLE workspace_memory ADD COLUMN conflict_group TEXT;
ALTER TABLE workspace_memory ADD COLUMN last_verified_at INTEGER;

-- Existing rows are classified by the scope they already live in: tenant rows
-- are tenant knowledge, global rows are platform instructions, task rows are
-- execution context and owner/customer rows are durable user memory.
UPDATE workspace_memory SET memory_class = CASE scope
    WHEN 'global' THEN 'platform_policy'
    WHEN 'tenant' THEN 'tenant_knowledge'
    WHEN 'task' THEN 'task_context'
    ELSE 'long_term' END;
UPDATE workspace_memory SET retention_class = CASE memory_class
    WHEN 'conversation_state' THEN 'ephemeral'
    WHEN 'task_context' THEN 'short'
    WHEN 'preference_inferred' THEN 'revalidating'
    WHEN 'tenant_knowledge' THEN 'managed'
    WHEN 'platform_policy' THEN 'managed'
    ELSE 'durable' END;
-- Apply the category retention window to legacy rows that have no explicit
-- expiry. Managed classes (tenant knowledge, platform policy) stay until their
-- owner changes or deletes them; that is their documented purpose.
UPDATE workspace_memory SET expires_at = updated_at + 7 * 86400
  WHERE memory_class = 'task_context' AND expires_at IS NULL;
UPDATE workspace_memory SET expires_at = updated_at + 365 * 86400
  WHERE memory_class IN ('long_term', 'preference_inferred') AND expires_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_workspace_memory_class
    ON workspace_memory(tenant_slug, memory_class, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_memory_expiry
    ON workspace_memory(expires_at);
CREATE INDEX IF NOT EXISTS idx_workspace_memory_key
    ON workspace_memory(scope, tenant_slug, subject_id, memory_key)
    WHERE memory_key IS NOT NULL;

-- One row per memory mutation. Content is never copied here: only its SHA-256
-- so an auditor can prove which version existed without retaining the text.
CREATE TABLE IF NOT EXISTS workspace_memory_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created','revalidated','superseded','contested','resolved','deleted')),
    actor_user_id TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    memory_class TEXT NOT NULL,
    scope TEXT NOT NULL,
    tenant_slug TEXT,
    content_sha256 TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_workspace_memory_revisions_memory
    ON workspace_memory_revisions(memory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_memory_revisions_tenant
    ON workspace_memory_revisions(tenant_slug, created_at DESC);

-- A deletion receipt is proof of what was deleted and where propagation
-- stands. entries_json holds ids, scopes and content hashes only.
CREATE TABLE IF NOT EXISTS workspace_memory_deletion_receipts (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    tenant_slug TEXT,
    filter_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(filter_json)),
    entries_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(entries_json)),
    deleted_count INTEGER NOT NULL DEFAULT 0,
    completed_at INTEGER NOT NULL DEFAULT (unixepoch()),
    propagation_status TEXT NOT NULL DEFAULT 'complete' CHECK (propagation_status IN ('pending','complete')),
    backup_expiry_at INTEGER,
    backup_status TEXT NOT NULL DEFAULT 'pending' CHECK (backup_status IN ('pending','expired'))
);
CREATE INDEX IF NOT EXISTS idx_workspace_memory_receipts_tenant
    ON workspace_memory_deletion_receipts(tenant_slug, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_memory_receipts_actor
    ON workspace_memory_deletion_receipts(actor_user_id, completed_at DESC);
