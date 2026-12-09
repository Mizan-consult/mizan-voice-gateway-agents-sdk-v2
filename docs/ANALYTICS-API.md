# Analytics API v1

GET /api/admin/analytics (platform administrator) and GET /api/client/analytics (authenticated tenant owner). Tenant scope comes from the session. Supply period=7d, 30d or 90d (default 30d). Windows are rolling UTC intervals ending at generated_at. Times are ISO 8601 UTC. Responses are private and must not be cached.

| Field | JSON type | Meaning |
|---|---|---|
| period | string | Selected window |
| generated_at | string | Snapshot request time |
| metrics | object | Named measurements |
| series | object | Named arrays of observed UTC day buckets with day and value |
| breakdowns | object | Named arrays of category and value |
| sources | object | Named objects with available (boolean) and latest_at (timestamp or null) |

Each measurement has value (number or null), unit, status (confirmed, estimated or unavailable) and source. Missing groups and series are null. Empty arrays mean a successful query with no rows. Missing telemetry is null. Counts refer to recorded events. A source timestamp is the latest underlying observation where known. Clients must tolerate additional keys. Monetary metrics use EGP piasters. Operational metrics never include message text or customer identifiers. Platform economics are restricted to the admin route.

Invalid periods return 400, missing authentication 401, insufficient privileges 403 and unsupported methods 405.

## Metric dictionary

| Audience | Fields | Definition |
|---|---|---|
| Both | calls, avg_duration, completion_rate, llm_errors | Sessions started in the window. Duration averages valid ended sessions. Completion rate is completed / ended. Errors sum recorded model errors. |
| Both | first_audio_latency | Mean of valid instrumented turn-to-first-audio samples in milliseconds. |
| Both | crm_exports, leads, tickets, bookings, invoices | Confirmed CRM/Desk exports, lead-module upserts, confirmed calendar operations and provider-accepted invoice emails. Outcomes require a stored external ID. Leads are null if a historical CRM module cannot be resolved. A lead upsert can update an existing lead. |
| Client | conversations, messages, accepted_replies | Distinct inbox threads with incoming messages, incoming message count and replies with a provider receipt, grouped by received time. |
| Client | customers, requests, follow_ups | Secure contacts whose latest call falls in the window, local requests created in the window, and those requests currently in progress. Customer counts cover identifiable voice contacts. |
| Client | voice_committed, voice_remaining, messages_used, messages_remaining | Current paid cycle independent of the selected reporting window. Committed seconds include active reservations. Expired entitlements have zero remaining. No matching subscription yields null. |
| Admin | revenue, active_subscriptions, mrr, arr | Live Paymob net cash receipts with full reversals deducted on their recorded reversal date. Active includes prepaid cancelled accounts until paid expiry. MRR sums auto-renewing active 30-day plan prices. ARR is estimated as 12 × MRR. |
| Admin | acquired_customers, customer_growth, retention, churn | First live payment in the window. Growth compares ending to starting paid tenant counts. Retention and churn use the same starting cohort, with 30-day coverage from payments truncated at reversal. Zero starting cohort gives null ratios. |
| Admin | observed_tokens, observed_model_cost | Recorded token volume and available estimated model cost in USD for generation observations in the Worker environment and configured Langfuse project. Missing pricing and uninstrumented usage can make totals partial. A zero aggregate with unknown measurement coverage yields null. |
| Admin | voice_metric_events | Sample-weighted event count in the existing voice Analytics Engine dataset. |
| Admin | cost_per_tenant, cost_per_call, cost_per_minute, margin | Platform operating cost in EGP piasters divided by distinct calling tenants, calls, or completed duration in minutes. Margin is (net cash revenue − cost) / positive net cash revenue. These four metrics use the last 7, 30, or 90 **complete UTC days** ending at the midnight immediately before or at generated_at. Every day must have a reconciled all-provider cost closure, including shared infrastructure. Missing closures, missing duration or zero denominators yield null for the affected metrics. |

Both responses include series.calls and breakdowns.calls_by_hour_utc. Admin also includes series.revenue and breakdowns.active_by_plan, channel_states, zoho_pending and model_generations. Channel states describe recorded connection status, and pending exports require reconciliation. Sparse buckets omit days with no recorded movement. An empty live ledger before the first verified payment yields unavailable commercial figures. Source latest_at is the newest scoped observation contributing to that query. A reachable aggregate API can have unknown observation freshness.

## Reconciliation and source diagnostics (additive contract)

Admin-only `gross_receipts` and `refunds` use EGP piasters; `payment_count` and `refund_count` use count. All use the same live-only ledger and rolling window as revenue; revenue = gross_receipts − refunds. Refunds represent recorded full reversals only, not partial refunds, processor fees or settlement bank balances. All four are null before the first verified live receipt. Tenant responses never expose platform economics.

Remote sources may return an optional `reason` when `available=false`: `not_configured`, `authentication_failed`, `rate_limited`, `upstream_error`, `invalid_response`, or `timeout_or_network`. No upstream body, URL containing credentials or secret is returned. Successful empty results remain distinct from failed queries. HTTP 403 alone does not prove an entitlement failure.

## Migration and configuration

Apply schema.sql and existing migrations through 018 in deployment order, then migration-019.sql on the same D1 database. Migration 019 is additive and repeatable. It links historical receipts to the originating checkout via its activation receipt and creates an optional finance close table. Only finalized all-provider daily totals belong in analytics_cost_closures. Each row requires a UTC day, verified cost_piasters, nonempty evidence_ref and verified_at. This release adds no automatic expense importer. Provider estimates never populate that table.

The admin route uses existing LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and ENVIRONMENT. Analytics Engine reads require ANALYTICS_ACCOUNT_ID and a restricted ANALYTICS_READ_TOKEN for the existing mizan_voice_latency dataset. Each upstream read times out after four seconds and fails independently. The tenant endpoint makes no upstream requests.

## Owner action reconciliation (both audiences)

- `owner_action_requests`: action rows created in the selected window, including cancelled and expired proposals. This is workflow volume, not delivery volume.
- `owner_actions_awaiting_confirmation`: those rows still awaiting confirmation and not expired at snapshot time.
- `owner_actions_unconfirmed`: those rows currently executing or unconfirmed; `owner_actions_failed`: those currently failed.
- `owner_actions_missing_receipt`: those rows marked confirmed without a matching confirmed nonempty provider receipt (same tenant, service, session, connection revision and external ID).
- `owner_linked_receipts`: existing confirmed provider receipt rows updated in the selected window with at least one matching confirmed owner action. Multiple matching proposals do not multiply receipts. This is a subset of CRM/Desk exports, **not an additional total**. Action creation and receipt update windows can differ.

All six metrics use count; both source groups (`owner_actions`, `owner_action_receipts`) return unavailable/null if the required schema is absent. Tenant scoping comes only from the authenticated session. No provider identifiers or contact data are returned. The existing provider ledger remains authoritative; this projection does not execute any action.

## Coordinated migration readiness

The current package scripts apply schema.sql or explicitly named individual files; they do not automatically apply 020 or 021. Wrangler's [[migrations]] section is for Durable Objects, not D1. Use the read-only `scripts/backend-readiness.sql` inventory against the intended D1 database to check schema object presence. Presence is necessary but not sufficient for full schema compatibility or runtime acceptance. Core readiness requires migration-020.sql, migration-021.sql and the existing provider receipt table; apply the missing core migrations only after explicit release authorization. Glass Box PR #111 reserves migration-022.sql for optional original outgoing Mizan TTS audio only, never caller audio or full-call recording. The inventory returns `readiness_group`, `core_ready` and `tts_schema_ready` (SQLite 0/1). Missing 022 does not affect `core_ready`; when archiving is disabled, only the core gate is required. When enabling archiving, additionally require `tts_schema_ready=1`, validated tenant policy, storage access and retention lifecycle. This is a schema-presence check, not proof of audio capture or active policy; it deliberately does not read the policy table, which may be absent. Coordinate final schema with #111; do not apply 022 before that migration is accepted and separately authorized. No production mutation or deployment during the owner pause.
