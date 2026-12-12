# Runtime configuration and feature availability

`src/lib/runtime-config.ts` derives honest feature states from the bindings that
exist at runtime. `GET /api/admin/runtime-config` (super admin) returns the
sanitized summary with `configuredSecrets` booleans only: no secret values are
ever returned or logged. `npm run config:check` prints the same summary derived
from `wrangler.toml` (secrets are runtime-only and reported separately).

States: `available`, `configuration_required`, `disabled`, `unavailable`, `failed`.

## Required bindings

| Binding | Consumer | Missing behavior |
| --- | --- | --- |
| `DB` | all persistence | unavailable |
| `AI` | voice LLM | voice unavailable |
| `ASSETS` | public pages | static pages unavailable |
| `TENANT_CONFIG` | tenant cache | falls back to DB |
| `BACKGROUND_QUEUE` | queue producer/consumer | background work unavailable |
| `MIZAN_VOICE_AGENT` | Durable Object | voice sessions unavailable |
| `SESSION_SECRET` | sessions, personal Messenger pseudonyms | sessions/personal unavailable |
| `CONTACT_ENC_KEY` | PII encryption | encryption features unavailable |
| `ADMIN_PASSKEY_HASH` | documented super-admin gate | reported unavailable |

`ADMIN_PASSKEY_HASH` is documented in `wrangler.toml` but the current super-admin
authorization is the database-backed session role (`portal_users.role`); the
passkey is not enforced by application code today. This is reported honestly as
`available` only when configured, and remains an open finding.

## Optional bindings

| Binding | Consumer | Missing behavior |
| --- | --- | --- |
| `VOICE_METRICS` | Analytics Engine latency points | `configuration_required`; metrics skipped |
| `AUDIO_BUCKET` | R2 archive of Mizan TTS output | `configuration_required`; nothing stored |
| `COMPANY_THINK` / `COMPANY_PI` / `COMPANY_CODE` | company fleet executors | role tasks blocked with `executor_unconfigured` |
| `VOICE_DEVICE_TENANTS` | cellular gateway enrollment | defaults to `mizan-hq` only |

`COMPANY_OPERATIONS = "enabled"` without executor Durable Object bindings is not
treated as fully available: the fleet reports `configuration_required` and each
unbound role is blocked instead of silently failing.

## Intentionally not enabled

The `VOICE_METRICS` Analytics Engine block in `wrangler.toml` stays commented out
until the account entitlement exists; the application treats it as optional.
`ELEVENLABS_TTS_ENABLED = "false"` and `SMART_TURN_MODE = "off"` are deliberate.
