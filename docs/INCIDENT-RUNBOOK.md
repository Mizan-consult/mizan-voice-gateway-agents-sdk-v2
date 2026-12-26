# Incident Runbook — Mizan Voice Gateway

Review date: 2026-12-19. This runbook records what the repository actually
implements and what still needs an authorized human decision. Nothing here was
exercised against production. Do not run a destructive drill against production;
read-only checks and a staging environment are the intended path.

Never include caller names, phone numbers, transcripts, audio, or secret values
in operational reports, chat logs, or tickets. Reference event IDs, tenant
slugs, timestamps, and error codes only.

## 1. Service restoration

1. Confirm the incident and the current Worker version with Wrangler
   (`wrangler versions list`, `wrangler versions view <version>`).
2. Roll back to the last known-good Worker version if the fault started with a
   deployment. A rollback does not revert D1 migrations: additive migrations
   are kept in place by design.
3. If the fault is configuration or a secret, re-set it with `wrangler secret
   put` / the dashboard, then redeploy or roll forward.
4. After restoration, verify: `/`, `/c/<slug>` (call page renders), an
   authenticated `/api/client/auth/me`, `/api/admin/health` (status `ok`), and
   one synthetic call to a test tenant. A 200 on `/` alone is not evidence
   that voice works.
5. Record the version, time, cause, and evidence in the incident log.

Rollback of a Worker does **not** undo data written by the faulty version.
Check `voice_background_outbox`, `integration_actions`, `booking_operations`,
`zoho_exports` and customer message states before declaring recovery.

## 2. Provider outage response

### LLM (Workers AI / OpenRouter)

| Symptom | Detection | Response |
|---|---|---|
| Primary LLM fails | `provider_failure` or `provider_degradation` alert; `provider_health_events` shows `workers-ai`/`openrouter` failures | Fallback model is used automatically. Monitor fallback health. If both fail, callers get an error message — never a fabricated answer. |
| Fallback LLM also fails | Both `workers-ai` and `openrouter` failing in `provider_health_events` | Check provider status pages; consider switching `VOICE_LLM_PROVIDER`; page on-call if persistent. |

### STT (Deepgram)

| Symptom | Detection | Response |
|---|---|---|
| Deepgram unavailable | `stt_unavailable` status on call page; `provider_health_events` shows `deepgram`/`stt` failures | Bounded reconnects (max 2). After exhaustion, caller is told STT is unavailable and can finish by text or end the call. Check Deepgram status page. |
| STT degradation | Elevated STT error rate but still connecting | Monitor; no caller-facing change required. |

### TTS (Google / Gradium / ElevenLabs)

| Symptom | Detection | Response |
|---|---|---|
| TTS provider fails | `provider_health_events` shows TTS failures; first-audio latency SLO alert | Automatic fallback to next configured provider (Google → Gradium → ElevenLabs). If all fail, `audio_unavailable` with reply shown as text. |
| TTS latency high | `latency_slo_violation` alert (>4000ms average) | Check TTS provider health; consider switching fallback provider. |

### Calendar / Zoho (external actions)

| Symptom | Detection | Response |
|---|---|---|
| Calendar write ambiguous | `booking_operations` status `uncertain`; `external_action_attempts` shows `provider_outcome_unknown` | **Do not auto-replay.** Human reconciles with provider evidence using `resolveExternalAction`. |
| Calendar write fails | `booking_operations` status `failed` | Tenant is told manual reconciliation is required. |

## 3. Suspected data leakage

### Detection

- `unexpected_pii_events` alert fires (any PII redaction event in the last hour)
- `pii_redaction_events` shows unusual category counts (e.g., `national_id`, `passport`, `card` in `call_transcript` context)
- Caller reports their data was read back to another caller

### Response

1. **Contain**: Identify the affected tenant(s) and time window from
   `pii_redaction_events` (tenant_slug, category, context, created_at).
2. **Assess**: Query `call_turns` for redacted transcripts in the window.
   Check whether any unredacted PII reached logs (`console.error`/`console.log`
   output), Langfuse traces, or external action payloads.
3. **Remediate**: If PII reached an unauthorized location, rotate affected
   credentials (e.g., `CONTACT_ENC_KEY` if encrypted fields are exposed),
   notify affected tenants per legal obligations, and patch the redaction gap.
4. **Report**: Document what was exposed, to whom, for how long, and the
   remediation steps. No caller PII in the report.

## 4. Credential compromise

### Detection

- Unusual provider API usage (spike in `provider_health_events` for one tenant)
- Failed login spikes in `auth_login_attempts`
- Unrecognized external action requests in `external_action_attempts`

### Response

1. **Rotate the compromised secret** with `wrangler secret put <NAME>`.
2. **Revoke affected sessions**: `SESSION_SECRET` rotation invalidates all
   sessions and call tickets; users sign in again.
3. **Revoke API keys** at the provider level (Deepgram, Google TTS, Gradium,
   ElevenLabs, OpenRouter, Zoho, Meta, Telegram).
4. **Review `external_action_attempts`** for unauthorized actions initiated
   during the compromise window. Mark uncertain actions for human resolution.
5. **Report**: Which secret, when discovered, what was accessed, remediation.

Never store secrets in the repository, docs, or logs. Secret names appear only
as booleans in `/api/admin/runtime-config`.

## 5. Key rotation and recovery

| Secret | If lost | Rotation |
|---|---|---|
| `SESSION_SECRET` | All sessions and call tickets invalid; users sign in again | Safe; expect sign-outs and short-lived ticket failures |
| `CONTACT_ENC_KEY` | Encrypted contact fields and staged outbox payloads unrecoverable | **Do not rotate blindly**: re-encrypt existing data with both keys first. Never rotate merely to change configuration. |
| `ADMIN_PASSKEY_HASH` | Admin gate cannot be passed | Set a new passkey hash |
| Provider API keys | That provider stops working | Rotate at the provider, then `wrangler secret put` |
| `MIZAN_HUB_CLIENT_SECRET` | Central sign-in fails | Rotate together with AI Hub |

Store an escrow copy of `CONTACT_ENC_KEY` and `SESSION_SECRET` somewhere the
owner controls. Never put them in the repository, a doc, or a log.

### Rotation procedure for CONTACT_ENC_KEY

1. Decrypt all `contact_enc` fields in `crm_contacts_secure` with the old key.
2. Re-encrypt with the new key.
3. Set `CONTACT_ENC_KEY` to the new key via `wrangler secret put`.
4. Verify existing calls can still decrypt contacts.

## 6. Queue backlog recovery

### Queue architecture

- `mizan-background` queue: 3 max retries, then message is dropped (no DLQ).
- Voice jobs are staged in `voice_background_outbox` (encrypted payload)
  before enqueue. The 5-minute cron replays due rows with deterministic event
  IDs.
- The consumer acknowledges only after the handler succeeds, so failed
  deliveries stay retryable.

### Detection

- `queue_backlog_growth` alert: dead-lettered tasks detected
- `repeated_retries` alert: 10+ retries for one job type
- `scripts/background-health.sql` reports aggregate pending/review counts

### Response

1. **Check consumer health**: Is the Worker processing queue messages?
   Look for `voice_queue_send_failed`, `voice_outbox_stage_failed` in logs.
2. **Replay staged jobs**: The 5-minute cron replays due `voice_background_outbox`
   rows. Force a cron run or wait for the next cycle.
3. **Recover external actions**: `recoverExternalActions` marks stale
   `integration_actions` claims as `uncertain` (never auto-replays).
4. **Dead-lettered tasks**: Check `dead_letter_events`. These require manual
   review — nothing is auto-replayed after max retries.
5. **Log labels to inspect**: `voice_outbox_stage_failed`,
   `voice_queue_send_failed`, `voice_outbox_recovery_failed`,
   `external_action_recovery_failed`.

## 7. External action reconciliation after outages

External actions use idempotency keys and explicit state transitions:
`pending → confirmed/failed/uncertain/cancelled/refunded`.

### After a provider outage

1. **Identify uncertain actions**: Query `booking_operations` and
   `integration_actions` for `status = 'uncertain'` or `state = 'uncertain'`.
2. **Query the provider**: Use `reconcileExternalAction()` through the tenant
   adapter's `reconcile` method (read-only — never a write).
3. **Resolve with evidence**: Use `resolveExternalAction()` with a provider
   reference (for confirmed) or written evidence (for failed/cancelled).
   `uncertain` always needs human resolution with provider evidence.
4. **Never blindly replay**: A duplicate webhook or queue delivery is absorbed
   by `background_events` and work-id claims; it must not create a second
   charge, message, or booking.

### Admin endpoints

- `GET /api/admin/alerts` — lists unresolved external action alerts
- Tenant-level: query `external_action_attempts` for attempt history

## 8. Tenant isolation incident response

### Detection

- `concurrency_saturation` alert: tenant at concurrent call limit
- `rate_limit_events` spikes for one tenant
- Cross-tenant data access attempts (logged as security events)

### Response

1. **Confirm isolation**: Verify the affected tenant's `voice_admissions`,
   `tenant_usage`, and `rate_limit_events` are scoped to their `tenant_slug`.
2. **Enforce limits**: Per-tenant concurrent call cap, LLM hourly rate limit,
   tool invocation hourly rate limit, and prompt-injection budget are all
   enforced atomically in D1.
3. **Isolate the tenant**: If abuse is confirmed, suspend the tenant
   (`UPDATE tenants SET status='suspended' WHERE slug=?`).
4. **Review KV cache**: `TENANT_CONFIG` is a cache in front of D1 — losing it
   slows requests but loses no tenant data. Invalidate per-tenant cache with
   `invalidateTenantCache(slug, domain, env)`.
5. **Report**: Which tenant, what abuse, what limits were hit, what action
   taken. No caller PII in the report.

## 9. Latency SLO violation

### SLOs

- **First-audio latency** (TTS): < 4000ms average per provider/operation
- **Turn latency** (LLM): < 8000ms average

### Response

1. Check `provider_health_events` for the slow provider/operation.
2. For TTS: verify fallback provider chain (Google → Gradium → ElevenLabs).
3. For LLM: verify fallback model chain (primary → fallback).
4. Check Deepgram endpointing (`endpointingMs: 200`) — lower values increase
   cost but may reduce perceived latency.
5. If both primary and fallback are slow, check provider status pages and
   consider temporarily reducing `TURN_GENERATION_BUDGET_MS`.

## 10. Handoff failure

### Detection

- `handoff_failures` alert: 3+ `transfer_to_human` failures
- Caller reports being unable to reach a human

### Response

1. Check `tool_execution_events` for `transfer_to_human` failures.
2. Verify `escalation_phone` is configured in `tenant_voice_config`.
3. Verify `canTransfer()` returns true for the tenant (not blocked by
   configuration).
4. Offer `callback_request` intent as an alternative if human transfer is
   unavailable.

## 11. Post-incident review

After service restoration:

1. **Timeline**: When did the incident start/end? What was detected first?
2. **Root cause**: Which component failed? Was it a provider, dependency,
   configuration, or code issue?
3. **Impact**: How many tenants/calls were affected? No PII in the report.
4. **Response**: What actions were taken? How long did each take?
5. **Follow-up**: What alerts fired? Did they detect the incident in time?
   Are thresholds correct?
6. **Action items**: Code changes, config changes, runbook updates, alert
   tuning.

Record the review in the incident log. Do not include caller names, phone
numbers, transcripts, or secret values.

## 12. Read-only readiness checks

Safe to run against any database:

```sh
node scripts/verify-build.mjs                        # Wrangler dry-run bundle
npx tsc --noEmit                                     # types
node scripts/db.mjs status [--local|--remote]         # migration inventory
node scripts/db.mjs inspect [--local|--remote]        # schema, read-only
wrangler d1 execute mizan-portal-db --remote \
  --file=./scripts/backend-readiness.sql              # schema readiness
wrangler d1 execute mizan-portal-db --remote \
  --file=./scripts/background-health.sql              # queue/action backlog
wrangler d1 time-travel info mizan-portal-db          # backup window
curl https://mizanconsult.com/api/admin/health        # service health (auth required)
curl https://mizanconsult.com/api/admin/alerts        # active alerts (auth required)
curl https://mizanconsult.com/api/admin/observability/snapshot  # metrics snapshot (auth required)
```

`scripts/db.mjs` refuses remote writes without `--production` and
`MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1`; do not set them during a drill.

## Known gaps

- No tested D1 restore procedure and no documented restore acceptance criteria.
- No dead-letter queue; outbox review is the safety net.
- No off-account export of D1 (a backup inside the same account is not
  protection against account loss).
- No documented key-escrow location in this repository (it must not be here).
- Provider-side outages are handled by fallbacks but not load-tested.
- Analytics Engine is unavailable; all metrics are D1-based.
