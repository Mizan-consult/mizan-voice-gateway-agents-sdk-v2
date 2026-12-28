# Privacy: stored conversation data, retention and deletion

This document is the policy and implementation boundary for conversation
content stored by the voice gateway. It covers what is stored, for how long,
who can read it and how it is deleted. It is part of the P0 security/privacy
hardening change; it does not authorize any production data deletion by itself.

The authoritative privacy policy and terms of use are maintained once, on AI
Hub (`https://ai.mizanconsult.com/privacy` and `/terms`, see
`src/lib/central-legal.ts`). This file is the technical boundary behind them,
not a second policy. `docs/COMPLIANCE-LIFECYCLE.md` maps the lifecycle controls
and reviews open requirements; neither document claims legal compliance.

## 1. What is stored

| Store | Content | Protection |
| --- | --- | --- |
| `call_sessions`, turns | Caller/Mizan text, contact fields | Contact fields AES-GCM encrypted (`CONTACT_ENC_KEY`); text turns are operational records |
| `customer_messages` | Customer message text and sender, replies | AES-GCM encrypted (`body_enc`, `reply_enc`) |
| `messenger_inbox` | Legacy Page message text and sender (PSID) | AES-GCM encrypted (`message_enc`, `reply_enc`) |
| `voice_chat_messages` | Support, Telegram and legacy Messenger conversation text | Dashboard/Telegram/Messenger conversations are tenant scoped; Messenger conversation identity is a keyed pseudonym, not the raw PSID |
| `support_messages` | Support thread text | Tenant scoped |
| `personal_messenger_turns` | Private assistant text and sender | AES-GCM encrypted (`input_enc`, `reply_enc`, `sender_enc`) |
| Workspace (`workspace_conversations`, `workspace_messages`, `workspace_runs`, `workspace_run_events`, `workspace_memory`) | Owner workspace chat text, run states, sanitized execution events, scoped memory | Tenant- and owner-scoped in D1; private to the owning user; memory separated by scope |
| `customer_message_outcomes` (PR #147) | Event ids, tenant and outcome codes only | No message content |
| TTS archive (optional, `AUDIO_BUCKET`) | Mizan's own generated speech, per tenant opt-in | 7-day retention, scheduled expiry |
| `voice_consent_receipts` (migration-040) | Tenant, call session, notice version, notice SHA-256, locale, channel, time, central policy links | No caller content, IP address, phone or user agent; read by tenant admins only |

### Never stored

- Caller microphone audio. No recording, buffering or upload of caller input
  exists in this service. The optional R2 archive holds only Mizan TTS output
  and is disabled unless a tenant opts in.
- Raw PSIDs as new conversation keys; provider identifiers stay inside
  encrypted payloads or keyed pseudonyms.
- Credentials in logs. Logs use sanitized reason codes and provider status
  codes, never tokens, message text or full phone numbers.

## 2. Retention policy

The scheduled handler runs the cleanup every 5 minutes:

- `MESSAGE_RETENTION_DAYS` (optional, default **180**, allowed 7–3650) controls
  `support_messages`, `voice_chat_messages`, `messenger_inbox` and terminal
  `customer_messages` (`accepted`, `closed`, `uncertain`). Rows older than the
  window are deleted entirely, including identifiers.
- `customer_messages` still awaiting a human decision (`queued`, `drafting`,
  `review`, `sending`) are **not** deleted: they may be an unresolved request or
  an ambiguous provider outcome. Operators must resolve or close them; after
  that they age out normally.
- Personal Messenger turns are deleted after 30 days by the existing recovery
  scan.
- Workspace messages, terminal runs and their stream events follow
  `MESSAGE_RETENTION_DAYS`; a conversation is removed only after its messages
  are gone, and queued/running runs are kept.
- Workspace memory follows its class (see below). Memory with an explicit
  `expires_at` is removed when it expires; memory without one expires at the
  end of its category window. Tenant knowledge and platform policy are managed
  classes: they are kept until their owner changes or deletes them, which is
  their documented purpose.
- Optional TTS archive clips expire after 7 days.
- Glass Box events have their own documented expiry.

### Memory classes and retention

`workspace_memory` rows carry exactly one class. The class fixes the allowed
scope, the precedence rank and the retention window
(`MEMORY_CLASS_POLICY` in `src/lib/workspace-memory.ts`):

| Class | Scope | Retention | Purpose |
| --- | --- | --- | --- |
| `conversation_state` | task | 1 day | live conversation state, rebuilt each session |
| `task_context` | task | 7 days | one task's working notes |
| `preference_inferred` | owner, customer | 30 days, revalidate after 14 | guess from behaviour, never reused unconfirmed |
| `long_term` | owner, customer, global | 365 days | durable user or shared learning |
| `preference_explicit` | owner, customer | 730 days | user-stated preference |
| `tenant_knowledge` | tenant | managed | tenant business knowledge |
| `platform_policy` | global | managed | platform instruction or policy |

A caller may request an earlier expiry but never a later one than the class
window. Inferred preferences older than the revalidation window are excluded
from prompts until re-confirmed.

Memory is prompt context, never an authorization source: a stored preference
is not consent for a payment, booking, message, deletion or any other external
action, and tools re-check their own permissions.

### Deletion receipts and backups

Requested memory deletions (by id, user, tenant, class or retention class) go
through `purgeMemory`: the row, its revision metadata and a receipt are written
in one D1 batch, so retrieval stops when the call resolves. The receipt records
ids, scopes, classes and content hashes only - never the deleted text - and
separates three states: `deletion_status: completed` (live row gone),
`propagation_status` (indexes and derived data; `complete` today because no
cache or stored summary holds workspace memory content), and `backup_status:
pending` with `backup_expiry_at` (D1 point-in-time backups are kept separately:
7 days on Workers Free, 30 on Workers Paid; the receipt records the 30-day
maximum so it never claims expiry too early). Deletion is not "fully erased"
while backups remain.

There is no legal hold or restore-from-backup procedure implemented here.
Backups and provider-side copies (Meta, Telegram, the LLM provider) are outside
this repository's control; their retention follows the provider agreements.

## 3. Access control

- Inbox and history APIs are authenticated by the signed portal session and
  every query is scoped by `tenant_slug`; personal Messenger history is further
  scoped by `user_id` and requires current membership in the tenant.
- Personal/company Messenger routing fails closed: a bound sender's message is
  consumed by the personal pane and is never redirected into the company inbox,
  even when personal routing is disabled or misconfigured.
- Session authorization is re-read from the database on every request, so a
  deleted user, demoted role or suspended tenant cannot keep using a stale
  session.

## 4. Implementation boundaries

- No migration deletes existing records. Retention only removes rows older than
  the configured window, at runtime.
- The cleanup swallows only "table not present" deployment differences; other
  failures are logged as `Message retention cleanup unavailable`.
- Dashboard/Telegram chat bodies are stored as text (tenant scoped) rather than
  encrypted at rest; this is a known remaining finding, not claimed as fixed.
- Memory deletion with receipts covers `workspace_memory`. Call transcripts,
  CRM summaries, learnings and tenant knowledge entries are separate stores
  with their own retention and no deletion-receipt endpoint yet; deleting one
  does not delete the others.
- PR #147 adds a content-free inbound outcome ledger; its own retention should
  be reviewed when #147 lands.

## 5. Configuration

Set the optional variables in the deployment environment (do not commit
production values): `MESSAGE_RETENTION_DAYS`,
`MESSENGER_CONVERSATION_DAILY_LIMIT` (default 20),
`MESSENGER_TENANT_DAILY_LIMIT` (default 100).

## 6. Verification

`tests/security-retention.test.mjs` checks the window, configuration bounds,
terminal-only deletion, preservation of unresolved rows, tolerance of missing
tables and pseudonymized Messenger identity with legacy history continuity.
`tests/memory-governance.test.mjs` checks memory class/scope separation,
tenant and user isolation of retrieval, explicit-over-inferred precedence,
contested contradictions, category expiry, revalidation and deletion receipts.
`tests/security-redaction.test.mjs` checks the central `redactPII` families
(Egyptian and international phone numbers, email, national ID, passport with
context, IBAN with mod-97, bank cards with Luhn, Arabic-Indic digits), that
look-alike values with a failed checksum survive, and that redaction is
idempotent. Provider-side retention of submitted audio or text is not
verifiable from this repository and is not claimed to be disabled.
They are focused regression evidence, not release gates.
