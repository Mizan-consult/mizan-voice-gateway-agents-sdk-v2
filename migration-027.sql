-- Independent email registration.
-- Pending registrations live here until the emailed link is verified; only then
-- are the tenant and portal user created. No subscription, API key, billing row
-- or other commercial entitlement is created by registration.
CREATE TABLE IF NOT EXISTS account_registrations (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  organization TEXT,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS account_registration_expiry ON account_registrations(expires_at);
