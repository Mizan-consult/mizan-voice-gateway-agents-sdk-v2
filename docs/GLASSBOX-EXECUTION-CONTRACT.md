# Glass Box execution-event contract (v1)

Status: implemented read projection. This document is the contract the other
workspace workstreams can build against.

## Purpose and non-goals

Glass Box turns real execution rows into a truthful, interactive view. This
contract normalizes tool, task, queue and subagent execution into one
sanitized envelope (`glassbox.execution.v1`) with stable IDs, status
semantics, recovery semantics, provider receipts and verified result
references.

It is **not** a second execution engine or event store. Every event is derived
from an existing authoritative table. It never exposes:

- private model reasoning, chain-of-thought or evaluation/summary text
  (`call_operations.evaluation_json`, `call_summary_ar`, model output),
- system prompts, prompt text or model messages,
- credentials, tokens, cookies or integration secrets,
- tool arguments, briefs, results or provider payloads,
- transcripts, caller names, phone numbers, emails or other raw PII,
- another tenant's rows.

A producer that passes untrusted data through `sanitizeExecutionEvent` gets an
allowlisted envelope or `null`. Unknown and prohibited fields are dropped and
reported as fixed redaction labels, never copied.

## Envelope

| Field | Type | Source / rule |
|---|---|---|
| `schema_version` | `"glassbox.execution.v1"` | Constant. Additive changes bump the minor suffix. |
| `event_id` | `evt_<32 hex>` | SHA-256 of schema version + source identity + state revision. Stable across reads. |
| `trace_id` | `trc_<32 hex>` | SHA-256 of the interaction/root identity. Groups related events. |
| `parent_event_id` | `evt_…` or null | Parent task event when the parent row is in the same page. Never guessed. |
| `execution_id` | `<kind>:<source id>` or null | Join key with `mizan.workspace.v1` `execution.id`. Derived from the authoritative source: task/subagent → `task:<company_tasks.id>`, tool → `owner_action:<owner_business_actions.id>`. Null when no workspace record exists; never guessed. |
| `tenant_scope` | tenant slug | Always the signed session's tenant. Never a query/body override. |
| `customer_scope` | opaque ID or null | Interaction/conversation/session ID only. Never a name or phone. |
| `product` | `voice` or `company` | Source runtime. |
| `kind` | `tool` \| `task` \| `queue` \| `subagent` | Execution class. |
| `operation` | code, e.g. `task.execute.content` | Fixed vocabulary; role is a validated code or `custom`. |
| `status` | see below | Execution status, not business outcome. |
| `outcome_code` | code, e.g. `delivery_unverified` | Fixed vocabulary documented in the panel labels. |
| `recovery` | see below | What a caller may safely do next. |
| `occurred_at` | ISO-8601 UTC | Authoritative source timestamp. |
| `evidence` | `complete` \| `partial` \| `unavailable` | Whether the projection has enough evidence to assert the status. |
| `attempt` | integer or null | Queue recovery attempts when the source records them. |
| `provider` | receipt or null | `{provider, receipt_id, state}` from an authoritative receipt row. |
| `result_refs` | string array (max 8) | Verified external references only (provider receipt IDs). |
| `artifact_ids` | string array (max 8) | `mizan.artifact-reference` v1 ids linked to this execution. Empty unless a real deliverable was recorded. |
| `redactions` | fixed labels | What the sanitizer removed from untrusted input. |

## Status semantics

| Status | Meaning |
|---|---|
| `pending` | Accepted but not started; waiting for a worker, provider or approval window. |
| `attempted` | A durable claim or attempt exists, but no start or terminal result is proven. |
| `running` | Claimed or in flight. No terminal result is asserted. |
| `awaiting_approval` | Local execution produced a result that needs an owner decision. |
| `awaiting_delivery` | Approved locally but not yet published or sent. |
| `succeeded` | The execution step finished and, where applicable, a provider receipt exists. |
| `failed` | Execution failed or a receipt could not be reconciled. |
| `uncertain` | An external side effect may exist, or the receipt is missing/mismatched. Reconcile before retrying. |
| `blocked` | Cannot start because a required executor or configuration is missing. |
| `cancelled` | Rejected or cancelled before completion. |
| `unknown` | Stored state is missing, conflicting or not verifiable. |

`succeeded` never implies the business outcome reached a recipient. Provider
acceptance is not recipient delivery; the existing Glass Box and Analytics
documentation remains authoritative for business outcomes.

## Recovery semantics

| Recovery | Meaning |
|---|---|
| `retryable` | A new attempt is safe or the scheduler will retry automatically. |
| `terminal` | Do not retry without a new owner decision or configuration change. |
| `manual_review` | An external side effect may exist; reconcile before retrying. |
| `not_applicable` | No failure is recorded. |
| `unknown` | Recovery cannot be determined from stored evidence. |

`manual_review` is used for ambiguous external submissions (unconfirmed Zoho
actions, unverified deliveries) and for exhausted queue retries. It is
deliberately not `retryable` because a blind retry could duplicate an external
action.

## Provider receipts and result references

Receipt states: `confirmed` (authoritative provider row with a non-empty
external ID), `accepted` (provider accepted a publication; recipient delivery
not proven), `unverified` (a receipt may exist but is missing or mismatched),
`none` and `unavailable` (receipt source could not be read).

Only an external ID that comes from an authoritative receipt column becomes a
`result_ref` (for example `zoho_exports.external_id` when `status='confirmed'`,
or `company_tasks.delivery_id` when the task is published). Invoice JSON,
message bodies and result text are never projected.

## Source adapters

| Kind | Authoritative source | Mapping notes |
|---|---|---|
| task | `company_tasks`, `company_audit` | Current state event plus lifecycle audit rows. `review` = awaiting approval, `approved` = awaiting delivery, `published` without `delivery_id` = unknown/unverified. |
| subagent | `company_tasks.parent_id` | Child tasks are subagent executions; trace follows the parent chain up to 16 levels. No child rows exist until the backend writes `parent_id`; none are invented. |
| queue | `voice_background_outbox`, `background_events` | Processed marker = succeeded. Attempts < 12 = retryable. Attempts >= 12 = failed/manual review. The cap mirrors `recoverCallJobs`. |
| tool | `owner_business_actions`, `zoho_exports`, `integration_actions` | Owner action state joined to the same-connection-revision provider receipt. Confirmed action without a matching receipt = uncertain/manual review. Generic integration actions project provider/operation codes, idempotency-scoped traces and receipt refs only; request hashes, error bodies and arguments are never selected. Actor, briefs and arguments are never selected. |

If a source query fails, `source_status[kind] = "unavailable"` and the other
sources still return. Unavailable is not zero.

## Authorization

- `GET /api/client/glassbox/executions` (clinic_admin session)
- `GET /api/admin/glassbox/executions` (super_admin session)
- `GET .../executions/workspace` renders the self-contained panel.

Query parameters: `exec_kind` (`all`, `tool`, `task`, `queue`, `subagent`),
`id` (exact event, trace or execution ID), `before` (epoch seconds), `cursor`
(opaque keyset cursor returned as `next_cursor`), `tenant` (admin selector only,
must equal the session tenant). `cursor` and `before` are mutually exclusive.
The cursor is scoped to the tenant and `exec_kind`; replay under another tenant
or filter is rejected with `400`.

Additive evidence endpoints (same authorization and tenant rule):

- `GET .../glassbox/improvements` → `glassbox.improvement.v1` counts and codes
  from the learning tables. Rule text, fingerprints, session IDs and reviewer
  identities are never returned; `applied` is `not_recorded` because no table
  records whether an approved learning reached live calls.
- `GET .../glassbox/usage-summary?period=7d|30d|90d` →
  `glassbox.usage.v1` numeric metrics with `confirmed`, `estimated` or
  `unavailable` status. It is not a billing source: no prices or invoices.
- `GET .../glassbox/audit?before=&limit=` → `glassbox.audit.v1` sanitized
  `company_audit` records: pseudonymous `audit_id`, fixed actor role, task
  execution link, state and time. Raw actor ids, briefs and results are never
  returned.

The tenant is always `SessionUser.tenantSlug` from the signed `__Host-`
session. The reader re-checks current membership, role and tenant suspension.
A requested tenant that differs from the session tenant is denied; it never
changes the scope. There is no device-identity reader for Glass Box and no
tenant override from a body or query string.

## Redaction audit of existing writers

| Writer | What it emits | Finding |
|---|---|---|
| `glassbox-events.ts` | `local-1` payload: tenant, product, operation/interaction IDs, state, outcome, timestamp | No transcript, prompt, tool argument, credential or PII. The payload is not projected by the workspace reader. Kept unchanged. |
| `tracing.ts` | Langfuse span attributes | Before this change the writer accepted arbitrary attributes from call sites; today's call sites are metadata-only, but the boundary was trust-based. Now `sanitizeTraceAttributes` allowlists keys and values, so a future call site cannot export prompt text, tool arguments or provider payloads. `executionTraceAttributes` exports only event/trace IDs and fixed codes. |
| `operational-metrics.ts` | Latency percentiles | Numeric only. |
| `glassbox-mobile.ts` | Whitelisted device event types, device status, server outcome counters, conservative `outcome_classification` | Never selects `detail`/`outcome`, device secrets or the raw admission IP key. `completed` is server-session only, `callback` is review-only, `transfer_status` stays `not_implemented`, and `business_action_verified` stays `false`. See [Dummy test-call cycle](CALL_CYCLE.md). |
| `glassbox-tts.ts` | Optional outgoing Mizan TTS frames | Tenant-policy gated, no caller microphone audio, no regeneration. |
| `background.ts` | `call_turns.transcript_redacted` | Stored through `redactPII`; Glass Box withholds cellular and conflicting-channel transcripts. |

Deliberately not projected anywhere in this contract: `company_audit.actor`,
`owner_business_actions.actor_channel`/`actor_sender`/briefs,
`zoho_billing_exports.invoice_json`, `call_operations.evaluation_json` and
call summaries (model inference, not execution evidence),
`voice_device_events.detail`/`outcome`, and
`voice_background_outbox.payload_enc`.

## Frontend extension slot

The frontend workstream can consume the JSON endpoint directly and render it
inside its own shell. Recommended slot id: `glassbox-executions`.

Rules for the slot:

1. Render only fields in the envelope; never infer an event that the API did
   not return.
2. Show `source_status`; an unavailable source is not an empty history.
3. Distinguish status from business outcome and show `recovery` before
   offering a retry.
4. Never request or display reasoning, prompts, arguments, transcripts or raw
   provider payloads.
5. The panel in `src/lib/glassbox-execution-panel.ts` is self-contained and can
   be replaced without editing the Glass Box workspace shell.

## Cross-workstream identity

- A workspace execution is identified by `execution.id` in `mizan.workspace.v1`.
- Glass Box reports the same value as `execution_id`; artifacts report it as
  `links.execution_id`, so the three contracts join on one stable key.
- `trace_id` groups related events. `parent_event_id` points only at a parent
  event present in the same page; an absent parent is null, not guessed.
- Artifact ids are `art1_<sha256>` from `mizan.artifact-reference` v1.

## Versioning

`glassbox.execution.v1` is additive. New optional fields may be added; removed
or re-typed fields require a new schema version. The existing `local-1` voice
event payload and `glassbox_operation_events` table are unchanged.
