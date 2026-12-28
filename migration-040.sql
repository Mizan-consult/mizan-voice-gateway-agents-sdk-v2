-- Consent receipts for voice calls.
--
-- A receipt records that a caller was shown the privacy notice and accepted it
-- before a call was admitted. It stores the notice version and the SHA-256 of
-- the exact notice text, never the caller's words, IP address or user agent, so
-- it can prove what was accepted without becoming a new store of personal data.
--
-- No foreign key to voice_admissions: admissions are purged after a day while
-- a consent receipt is kept as evidence. call_sessions does not exist yet when
-- the call is admitted, so tenant_slug and session_id are plain columns.
--
-- Additive only. Apply before deploying code that writes receipts; a call that
-- asks to record consent fails closed when this table is missing.

CREATE TABLE IF NOT EXISTS voice_consent_receipts (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    session_id TEXT NOT NULL,
    notice_version TEXT NOT NULL,
    notice_sha256 TEXT NOT NULL,
    locale TEXT NOT NULL DEFAULT 'ar',
    source TEXT NOT NULL DEFAULT 'web_call'
        CHECK (source IN ('web_call', 'embed', 'telephony', 'other')),
    accepted_at INTEGER NOT NULL DEFAULT (unixepoch()),
    privacy_url TEXT,
    terms_url TEXT
);
-- One receipt per admitted call; a retried request returns the existing one.
CREATE UNIQUE INDEX IF NOT EXISTS idx_voice_consent_session
    ON voice_consent_receipts(tenant_slug, session_id);
CREATE INDEX IF NOT EXISTS idx_voice_consent_tenant_time
    ON voice_consent_receipts(tenant_slug, accepted_at DESC, id DESC);
