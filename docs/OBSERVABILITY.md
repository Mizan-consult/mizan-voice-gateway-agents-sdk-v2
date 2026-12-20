# Observability — Mizan Voice Gateway

Production visibility into call outcomes, latency, provider health, queue
behavior, retries, PII redaction, handoffs, concurrency, and tenant rate limits.
All metrics are stored in D1 (the existing `mizan-portal-db` database); the
Analytics Engine binding (`VOICE_METRICS`) remains **unbound** because this
account lacks the entitlement (Worker upload fails with error 10089). All
observability writes are best-effort: a metrics failure never fails a call.

## Data model

New tables added by `migration-042.sql`. All are additive; no existing columns
change. No caller identifiers, transcripts, audio, or credentials are stored.

| Table | Purpose |
|---|---|
| `provider_health_events` | Per-provider, per-operation success/failure/latency (STT, LLM, TTS, calendar, Zoho) |
| `retry_events` | Background queue and external-action retry attempts, attempt number, exhaustion |
| `dead_letter_events` | Tasks that exceeded all retries and were not delivered |
| `pii_redaction_events` | Counts of PII redaction by category and context (no content stored) |
| `concurrency_events` | Concurrent call samples per tenant vs configured limit; saturation flag |
| `rate_limit_events` | Per-tenant, per-endpoint rate limit hits (blocked vs passed) |
| `tool_execution_events` | Per-tool success/failure counts |
| `llm_rate_log` / `tool_rate_log` | Rolling hourly counters for per-tenant LLM/tool rate limiting |

All tables have `tenant_slug` and `created_at` indexes. Retention is 90 days by
default, controlled via `OBSERVABILITY_RETENTION_DAYS`.

## Metric emission

### Voice agent (`src/agent.ts`)

Emits on every call:
- **Provider health**: Deepgram STT connect/fail, LLM primary/fallback success/failure/latency, TTS provider success/failure per turn.
- **Tool execution**: `tool_success` / `tool_error` for each Conversation Manager tool outcome.
- **PII redaction**: Per-category counts when caller transcripts or agent replies contain redacted identifiers (mobile, email, national ID, passport, IBAN, card, landline, international phone).
- **Concurrency**: Sampled at call connect and at call end — concurrent call count vs tenant limit, with a `saturated` flag.

### Background queue (`src/lib/background.ts`)

Emits a concurrency sample when `end_session` is processed (call capacity release).

### Queue consumer (`src/index.ts`, `queue()`)

Emits a `retry_event` when a background message fails and is re-queued.

### Scheduled cron (`src/index.ts`, `scheduled()`)

Every 5 minutes: evaluates all alert rules against the observability snapshot and
logs alerts. Weekly (Monday 06:00 UTC): purges observability events older than
90 days.

## API endpoints

All endpoints require `super_admin` authentication and return PII-free JSON.

### `GET /api/admin/observability/snapshot?tenant=<slug>`

Returns the observability snapshot for all tenants or one tenant:

```json
{
  "snapshot": {
    "generatedAt": 1734567890,
    "tenantSlug": "mizan-hq",
    "providerHealth": [
      { "provider": "deepgram", "operation": "stt", "total": 100, "succeeded": 98, "failed": 2, "avg_latency_ms": 120 }
    ],
    "retries": [
      { "job_type": "call_background", "total": 5, "exhausted": 0 }
    ],
    "deadLetters": [
      { "job_type": "customer_message", "total": 0 }
    ],
    "piiEvents": [
      { "category": "mobile", "total": 3 }
    ],
    "concurrency": { "peak": 3, "saturated_samples": 0 },
    "rateLimits": [
      { "endpoint": "llm", "limit_type": "hourly", "total": 0 }
    ],
    "toolExecutions": [
      { "tool_name": "transfer_to_human", "total": 2, "succeeded": 2, "failed": 0 }
    ]
  }
}
```

### `GET /api/admin/alerts?tenant=<slug>`

Evaluates alert rules against the snapshot and returns active alerts:

```json
{
  "alerts": [
    {
      "ruleId": "provider_failure:deepgram:stt:mizan-hq",
      "name": "deepgram stt failure rate",
      "severity": "critical",
      "tenantSlug": "mizan-hq",
      "message": "deepgram/stt failed 5/10 calls (50%)",
      "response": "Check provider status page; switch to fallback provider; page on-call if persistent.",
      "runbook": "INCIDENT-RUNBOOK.md#provider-failure",
      "firedAt": 1734567890,
      "dedupeKey": "provider_failure:deepgram:stt:mizan-hq"
    }
  ],
  "evaluatedAt": 1734567890
}
```

### `GET /api/admin/health`

Returns overall service health:

```json
{
  "status": "ok",
  "criticalAlerts": 0,
  "warningAlerts": 0,
  "providerFailures": 0,
  "evaluatedAt": 1734567890
}
```

`status` is `ok`, `degraded` (warnings), or `degraded` (criticals).

### `POST /api/admin/observability/purge?days=90`

Purges observability events older than the given days (1–365). Super admin only.

## Alert rules

| Rule | Severity | Min events | Window | Fires when |
|---|---|---|---|---|
| `latency_slo_violation` | warning | 5 | 1h | TTS first-audio latency > 4000ms average |
| `turn_latency_slo_violation` | warning | 10 | 1h | LLM turn latency > 8000ms average |
| `provider_failure` | critical | 3 | 1h | Provider/operation error rate > 50% |
| `provider_degradation` | warning | 5 | 1h | Provider/operation error rate 15–50% |
| `queue_backlog_growth` | warning | 1 | 5m | Any dead-lettered task in last hour |
| `repeated_retries` | warning | 10 | 1h | 10+ retries for one job type |
| `tool_failures` | warning | 5 | 1h | Tool failure rate > 30% |
| `unresolved_external_actions` | critical | 1 | 1h | External actions without provider confirmation |
| `unexpected_pii_events` | critical | 1 | 1h | Any PII redaction event |
| `concurrency_saturation` | critical | 1 | 5m | Concurrent calls at tenant limit |
| `handoff_failures` | warning | 3 | 1h | 3+ transfer_to_human failures |

Alerts dedupe by `ruleId` within the evaluation window. Severity order:
critical > warning > info.

## Rate limits and abuse prevention

### Per-tenant concurrent call cap

Enforced atomically in `reserveVoiceCall` (`src/lib/voice-access.ts`): the
tenant's active `voice_admissions` count must be below its `concurrent_calls`
entitlement limit. Refused calls get a generic 429; owners see detailed
diagnostics via `voiceAdmissionDiagnostics`.

### Per-tenant LLM hourly rate limit

`TenantRateLimiter.checkLlmRate()` (`src/lib/rate-limit.ts`) enforces a rolling
hourly cap (default 60 LLM calls/tenant/hour) via `llm_rate_log`. Callers
record each LLM invocation with `recordLlmCall()`.

### Per-tenant tool invocation hourly rate limit

`checkToolRate()` enforces a rolling hourly cap (default 120 tool
invocations/tenant/hour) via `tool_rate_log`.

### Provider egress restrictions

`isEgressAllowed(host)` checks outbound hostnames against
`INTEGRATION_ALLOWED_HOSTS` (comma-separated allowlist). No restriction if the
list is empty. Used by calendar webhook validation (`validateWebhook` in
`src/lib/operations.ts`).

### Prompt-injection budget

`checkPromptInjectionBudget()` counts suspicious patterns per call
(ignore-previous-instructions, jailbreak, system-prompt leakage, verbatim
repetition, safety disregard). Default budget: 3 patterns per call. Exceeding
it returns `allowed: false`.

### Abuse detection

`detectAbuse()` combines abuse signals (prompt injection, rapid repeat, egress
violation, rate exhaustion). High-severity signals cause safe rejection.

## How Analytics Engine status was verified

The `[[analytics_engine_datasets]]` block for `VOICE_METRICS` is **commented out**
in `wrangler.toml` with this note:

> "Temporarily disabled: this account lacks the Analytics Engine entitlement, and
> any Worker upload carrying this binding fails with error 10089."

All observability metrics are written to D1 instead, so the platform is
operational without Analytics Engine. The binding can be re-enabled only after
the dashboard/API accepts it again.
