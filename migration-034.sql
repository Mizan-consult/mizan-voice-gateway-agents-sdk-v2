-- Mizan Workspace application v1 (Hono surface).
-- Durable conversations, reconnect-safe runs, persisted stream events and
-- scoped memory. Every row is tenant-scoped; owner/tenant/customer scopes are
-- enforced by the application layer and never by a client-supplied tenant id.

-- One private conversation per authenticated user. tenant_slug comes from the
-- signed session, never from the request body.
CREATE TABLE IF NOT EXISTS workspace_conversations (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
    owner_user_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    agent TEXT NOT NULL DEFAULT 'mizan',
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','archived')),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_message_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_workspace_conversations_owner
    ON workspace_conversations(tenant_slug, owner_user_id, updated_at DESC, id DESC);

-- Messages are append-only content; a run may update its own assistant message
-- while streaming and finalize it exactly once.
CREATE TABLE IF NOT EXISTS workspace_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES workspace_conversations(id) ON DELETE CASCADE,
    tenant_slug TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
    body TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'complete' CHECK (state IN ('streaming','complete','cancelled','failed')),
    client_message_id TEXT,
    run_id TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
-- A retried submission with the same client id never creates a second message
-- or a second run.
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_messages_client
    ON workspace_messages(conversation_id, client_message_id)
    WHERE client_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_messages_thread
    ON workspace_messages(conversation_id, created_at DESC, id DESC);

-- One agent execution per submitted message. idempotency_key is the client
-- message id, so a duplicate POST returns the existing run.
CREATE TABLE IF NOT EXISTS workspace_runs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES workspace_conversations(id) ON DELETE CASCADE,
    tenant_slug TEXT NOT NULL,
    user_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued','running','succeeded','failed','cancelled','interrupted')),
    idempotency_key TEXT NOT NULL,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    started_at INTEGER,
    heartbeat_at INTEGER,
    finished_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_runs_idempotency
    ON workspace_runs(conversation_id, idempotency_key);

-- Persisted stream events. SSE clients replay from Last-Event-ID, so a
-- reconnect never re-runs the agent and never duplicates a message.
CREATE TABLE IF NOT EXISTS workspace_run_events (
    run_id TEXT NOT NULL REFERENCES workspace_runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    tenant_slug TEXT NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (run_id, seq)
);

-- Hierarchical memory. A row belongs to exactly one scope:
--   global   tenant_slug NULL      read: any active member, write: platform owner
--   owner    owner_user_id set     read/write: that owner only
--   tenant   tenant_slug set       read/write: admins of that tenant only
--   customer tenant_slug+subject   read/write: admins of that tenant only
--   task     tenant_slug+conversation  read/write: the conversation's owner
CREATE TABLE IF NOT EXISTS workspace_memory (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('global','owner','tenant','customer','task')),
    tenant_slug TEXT,
    owner_user_id TEXT,
    conversation_id TEXT,
    subject_id TEXT,
    kind TEXT NOT NULL DEFAULT 'fact',
    content TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_workspace_memory_scope
    ON workspace_memory(scope, tenant_slug, owner_user_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_memory_subject
    ON workspace_memory(tenant_slug, subject_id, updated_at DESC, id DESC);
