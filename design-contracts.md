# Mizan — Design Contracts

Versioned design and truthfulness contracts shared by the Mizan voice gateway UI,
the three WorkBuddy design references and the repository implementation.
This document replaces the previous `SPRINT_LOG.md` (renamed; see git history).

## 1. Reference designs

| Surface | WorkBuddy reference | Local replica | Implementation |
|---|---|---|---|
| Public landing (AR/RTL + EN) | <https://www.workbuddy.ai/space/d/NU0gydpBbc5ZSQmTeEzxFq> | [`docs/design/workbuddy/mizan-landing.html`](docs/design/workbuddy/mizan-landing.html) | `public/index.html`, `public/css/landing.css`, `public/js/landing.js` |
| Visitor call lobby (AR/RTL + EN) | New WorkBuddy export (2026-12-25) | [`docs/design/workbuddy/mizan-call.html`](docs/design/workbuddy/mizan-call.html) | `src/lib/call-lobby-page.ts`, `public/css/call-lobby.css`, `public/js/call-lobby.js` |
| Workspace execution ledger (EN) | <https://www.workbuddy.ai/space/d/A58jOEE0SBCPeUm1eZBeXv> | [`docs/design/workbuddy/mizan-workspace.html`](docs/design/workbuddy/mizan-workspace.html) | `public/workspace.html`, `public/js/workspace-app.js`, `public/js/workspace-executions.js`, `public/css/workspace.css` |
| Workspace conversation + ledger (AR/RTL + EN) | <https://www.workbuddy.ai/space/d/IRhuZliriwUtaNG50RbNWS> | [`docs/design/workbuddy/mizan-conversation.html`](docs/design/workbuddy/mizan-conversation.html) | `public/workspace.html`, `public/js/workspace-app.js`, `public/js/workspace-executions.js`, `public/css/workspace.css` |

The WorkBuddy HTML files are standalone, interactive prototypes over sample D1-shaped
rows. Their projections, receipts and events use faithful browser ports of
`src/lib/workspace-contract.ts`; their buttons preview operator flows and never call
external APIs. See [`docs/design/README.md`](docs/design/README.md) for the full index.

## 2. Canonical contract: `mizan.workspace.v1`

Contract source of truth: [`src/lib/workspace-contract.ts`](src/lib/workspace-contract.ts).

```json
{
  "statuses": [
    { "status": "queued", "semantics": "Recorded and waiting for a worker or the tenant team. Nothing external has run." },
    { "status": "running", "semantics": "A worker holds it and is doing the work now." },
    { "status": "awaiting_approval", "semantics": "A human decision is required before it can continue." },
    { "status": "awaiting_delivery", "semantics": "Prepared or approved locally; external delivery is not recorded as complete." },
    { "status": "succeeded", "semantics": "The source recorded a terminal success and a verified receipt exists. The receipt's kind says exactly what was verified." },
    { "status": "failed", "semantics": "Terminal failure with no verified result." },
    { "status": "cancelled", "semantics": "Withdrawn or rejected; nothing further will run." },
    { "status": "uncertain", "semantics": "An external attempt may have happened, or the recorded state cannot be verified. Do not retry blindly; reconcile first." },
    { "status": "blocked", "semantics": "Cannot proceed until configuration or input is fixed." },
    { "status": "closed", "semantics": "Manually closed without a verified external result." }
  ],
  "receipt_kinds": [
    "provider_receipt",
    "delivery_receipt",
    "calendar_confirmation",
    "crm_export",
    "desk_export"
  ],
  "contract": "mizan.workspace.v1"
}
```

### Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/client/workspace` | Workspace summary |
| GET | `/api/client/workspace/contract` | Machine-readable contract descriptor |
| GET | `/api/client/workspace/executions?kind=&before=&limit=` | Keyset-paginated projections |
| GET | `/api/client/workspace/executions/<kind>:<source id>` | One execution plus its stored events |
| GET | `/api/client/share-links` | Signed-session tenant call link, widget code, QR/social links (401 without a session) |
| GET | `/call/:slug` | Public server-rendered pre-call lobby for a non-suspended tenant (404 otherwise) |
| GET | `/c/:slug` | Public voice call page (existing runtime) |
| GET | `/widget/:slug.js` | Official embeddable floating call widget for the tenant |

### Statuses (10, fixed meaning across all sources)

| Status | Arabic label | Semantics | Operator rule |
|---|---|---|---|
| `queued` | قيد الانتظار | Recorded and waiting for a worker or the tenant team. Nothing external has run. | Safe to wait unless stalled. |
| `running` | جارٍ التنفيذ | A worker holds it and is doing the work now. | Do not duplicate; watch or inspect the trace. |
| `awaiting_approval` | بانتظار الموافقة | A human decision is required before it can continue. | Human decision needed; check owner-action expiry first. |
| `awaiting_delivery` | بانتظار التسليم | Prepared or approved locally; external delivery is not recorded as complete. | Approved locally only; not external proof. |
| `succeeded` | ناجح | The source recorded a terminal success and a verified receipt exists. | Check the receipt kind — it states exactly what was proven. |
| `failed` | فشل | Terminal failure with no verified result. | Terminal, unverified; review the reason before new work. |
| `cancelled` | ملغي | Withdrawn or rejected; nothing further will run. | Stopped; create a new source record only if requirements change. |
| `uncertain` | غير مؤكد | An external attempt may have happened, or the recorded state cannot be verified. | Reconcile first — never blind-retry. |
| `blocked` | متوقف | Cannot proceed until configuration or input is fixed. | Fix the input or configuration, then follow up. |
| `closed` | مغلق | Manually closed without a verified external result. | Closed locally; do not infer external delivery. |

Status groups used by the UI: `active` (`queued`, `running`, `awaiting_delivery`),
`attention` (`awaiting_approval`, `uncertain`, `blocked`, `failed`),
`terminal` (`succeeded`, `cancelled`, `closed`).

### Receipt kinds (5, verified only)

| Receipt kind | Proves | Does not prove |
|---|---|---|
| `provider_receipt` | The messaging provider accepted the reply and recorded `customer_messages.receipt_id`. | Delivery to the recipient's device or read status. |
| `delivery_receipt` | The publication provider returned a delivery id for the company task. | Audience engagement or downstream rendering beyond the recorded delivery. |
| `calendar_confirmation` | The external calendar provider returned a booking id confirming the booking exists. | A Mizan promise or proof that the attendee attended. |
| `crm_export` | A confirmed `zoho_exports` record matches the owner action's `verified_receipt`. | The customer's response or follow-through. |
| `desk_export` | A confirmed Zoho Desk export record matches the owner action's `verified_receipt`. | Ticket resolution or customer acknowledgement. |

A `WorkspaceReceipt` is constructed only after an authoritative row proves the
reference; `verified` is the literal `true`. A missing receipt is shown as missing,
never inferred from an approval.

### Kinds and authoritative sources

| Kind | Label | D1 source table |
|---|---|---|
| `message` | Message / رسالة | `customer_messages` |
| `task` | Task / مهمة | `company_tasks` |
| `request` | Request / طلب | `client_queries` |
| `booking` | Booking / حجز | `booking_operations` |
| `owner_action` | Owner action / إجراء المالك | `owner_business_actions` |

No kind has its own storage; the contract adds no table and writes nothing.
`native_status` is always the untouched source value, and `status` is a documented
projection over it.

### Next actions

`none` (لا إجراء مطلوب) · `review` (مراجعة واعتماد أو رفض) ·
`reconcile` (تحقق من النتيجة لدى المزوّد قبل الإعادة) ·
`follow_up` (متابعة العائق أو السبب).

## 3. Invariants (7)

1. **Verified success** — `status === 'succeeded'` only with `receipt.verified === true`.
2. **Acceptance ≠ delivery** — a `provider_receipt` proves provider acceptance, not recipient delivery.
3. **Native vs projected** — `native_status` is untouched; `status` is the documented projection.
4. **Session tenant only** — `tenant_scope` comes from the signed session; no query/body override.
5. **Partial is not absent** — absence from a partial page is not proof of absence; read `source_status` and `sources` (`available | partial | unavailable`).
6. **One stable identity across contracts** — `execution.id` is `<kind>:<source id>` and equals Glass Box `execution_id` and `links.execution_id` on `mizan.artifact-reference` v1 artifacts.
7. **No PII, no unapproved writes** — no message bodies, contact data, credentials or model reasoning in the ledger; external writes require explicit approval.

## 4. Identity, links and pagination

- ID syntax: `<kind>:<source id>`; parse on the **first** colon (source ids may contain colons). Pattern: `^[a-z_]{2,20}:[A-Za-z0-9_.:-]{1,160}$`.
- `links.parent_execution_id` — delegated parent task from `company_tasks.parent_id` (`task:<id>`), else `null`.
- `links.trace_id` — Glass Box trace id when recorded, else `null`.
- `links.artifact_ids` — `mizan.artifact-reference` v1 ids for deliverables; `[]` means not linked, never unrelated.
- Timestamps are Unix seconds (`created_at`, `updated_at`, `occurred_at`).
- Pagination is keyset: `before=<updated_at>.<execution id>`, order `updated_at desc, id desc`, limit default 25 / max 50.
- `extensions` is the reserved extension bag; unknown fields and unknown enum values must be ignored.
- Join key across contracts: `execution.id` = `glassbox.execution_id` = `artifact.links.execution_id`.

## 5. Authorization and truthfulness

- Allowed workspace roles: `super_admin`, `clinic_admin`; membership and tenant status are re-read from D1 on every request.
- `tenant_scope` is the signed session tenant; the API accepts no tenant parameter.
- Unavailable sources are reported as `unavailable`, never as zero.
- Unsupported capabilities are shown as explicit limitations or a clear link to the Portal, never a silent disabled button or fabricated success.
- `source_status`: `available` (all sources), `partial` (some unavailable), `unavailable` (all unavailable → `503`).

## 6. Surfaces defined by the references

### Landing page (`mizan-landing.html`)

- Arabic-first RTL (with EN toggle) public explanation of the operations workspace.
- Hero: “اعرف ما حدث فعلًا. واعرف خطوتك القادمة.” with a live case switcher showing the same source state projected differently (accepted + receipt vs accepted without receipt vs calendar-confirmed booking).
- Five authoritative sources, one Mizan identity, single stable ID format.
- Seven design principles (see §3) with a practical example per principle.
- Ten statuses with search/filter across groups.
- Five receipt kinds guide dialog.
- Declared limits from day one (see §7).
- Bilingual content, theme persistence, dialogs; no production writes.
- Customer voice access (`#call`): active `call_url`, official widget embed code, direct/pre-call links, locally generated QR, social share links, and a browser-local owner preview. The official `/widget/<slug>.js` script is used instead of a second mock widget; QR generation is local (`qrcode-generator`, MIT) rather than an external image API.

### Visitor call lobby (`/call/:slug`)

- Server-rendered per tenant from `resolveTenant`; suspended or unknown slugs return a 404 page. `/call` redirects to `/call/mizan-hq`.
- Voice launch targets the real `/c/:slug` call page; microphone check is an optional local browser test that never records or uploads audio.
- QR and share links target the same tenant call page. Signed-in staff can fetch their own link from `GET /api/client/share-links`; manual input accepts only a tenant slug or `/c/<slug>` link and never creates an external redirect target.
- The owner preview updates only the current browser view; it does not write tenant configuration or persist cross-tenant state.

### Workspace execution ledger (`mizan-workspace.html`)

- App shell: sidebar with work queues (All work, Needs approval, Reconcile first, Follow-ups, Verified receipts), authoritative-source indicator, tenant isolation note.
- KPI row (needs approval, uncertain, in motion, verified receipts), “start here” highest-value actions, queue panel with kind tabs, status / next-action / receipt filters, search, active chips, keyset paginated table (10/25/50 rows), mobile cards.
- Row drawer: projected status vs native status, status semantics, next action, receipt explanation, raw fixture metadata, source links.
- Approval banner states expiry and prevents blind retry; uncertain banner directs reconciliation first.
- Status & receipt guide modal documents all 10 statuses and 5 receipt kinds.

### Conversation workspace (`mizan-conversation.html`)

- Three-pane layout (rail, conversation/ledger center, inspector) with mobile pane tabs.
- Left rail: private conversations list (search, new, rename, archive), work queues, authoritative sources with sample source-status scenarios (`available`, `partial` — bookings unavailable, `unavailable` — 503).
- Center: conversation with Mizan (SSE-style streamed activity, stop/partial retention as cancelled, reconnect without replay, dedupe by client id) and unified execution ledger view with keyset pagination.
- Inspector: execution detail, evidence, events, receipts, artifact card/preview, approvals and raw metadata.
- Error states mapped to stored run error codes (`run_timeout`, `output_truncated`, `generation_failed`, `interrupted`, `empty_result`, `empty_history`, `account_unavailable`, `member_unavailable`, `conversation_missing`, `cancelled`, `agent_unavailable`, `unknown`).
- Event labels cover run, message, tool, task proposal, outbound/Messenger proposal, approval, completion/failure/cancel, and stream timeout reconnect.
- Sample catalog shows shared Mizan runtime (no second runtime), available and unavailable agent profiles with real reasons.

## 7. Declared limits

| Area | Declared limit |
|---|---|
| `search` | Text search only (2–120 chars) with short timeout and stale-response guard; no semantic search claim. Full call details remain in the Portal call log. |
| `agents` | Catalog profiles run on the same Mizan runtime and identity; profile choice is stored conversation metadata; unavailable profiles are disabled with the real discovery reason. |
| `approvals` | Only `task.proposed` start/retry can be confirmed from Workspace using the stored `event_seq` and required permissions. Outbound, Messenger, general approval proposals and ledger rows are confirmed in the Portal / Team Operations. |
| `email delivery` | Offered only when the artifact reference declares support. Result reports mail-transport acceptance; `delivery_confirmed` stays false unless the transport proves otherwise. |
| `knowledge & files` | List/add/edit only; no delete or document upload in Workspace UI. Artifacts originate from executed tasks and messages, not manual upload. |
| `memory` | Customer-scoped memory exists in storage but is not auto-injected into conversations until a conversation is tied to a specific customer. Sharing to tenant scope is owner-only with newly redacted text. |

## 8. Design tokens (from the WorkBuddy references)

| Token group | Values |
|---|---|
| Surfaces | `--bg #f3f5f1`, `--surface #ffffff`, `--surface-soft #f8faf7`, `--surface-warm #fbfaf6`, `--sidebar/--rail #fbfcf9` |
| Ink | `--ink #17241f`, `--ink-2 #33453e`, `--muted #5c6d64`–`#66756e`, `--muted-2 #7d8b84`–`#8a9690` |
| Lines | `--border #e2e8e1`, `--border-strong #cfd8cf` |
| Brand | `--brand #1f6b57`, `--brand-dark #175344`, `--brand-soft #e7f3ee`, `--brand-line #c5e3d5` |
| Status roles | amber `#a85d08` / `#fff4df`, rust `#b54708` / `#fff0e8`, red `#b42318` / `#fdecea`, blue `#2563a8` / `#ebf3fc`, violet `#6750a4` / `#f1eefb`, green `#1e754d` / `#e8f6ee`, plum `#9a2c5b` / `#fceef4`, gold `#8b6b1f` / `#fbf5e6` |
| Kind colors | message blue `#2563a8`, task violet `#6750a4`, request teal `#0f766e`, booking amber `#b96a0b`, owner_action red `#b42318` |
| Type | `IBM Plex Sans Arabic` + `DM Sans`, mono `JetBrains Mono` |
| Radii / shadow | 9–10px controls, 14–16px cards, 24px hero; three shadow levels |

In the app these are mirrored by the `--ws-*` tokens documented in
[`docs/WORKSPACE-UI-SYSTEM.md`](docs/WORKSPACE-UI-SYSTEM.md).

## 9. Related contracts

- [`docs/WORKSPACE-UI-SYSTEM.md`](docs/WORKSPACE-UI-SYSTEM.md) — design tokens, components, execution/Glass Box/artifact slots.
- [`docs/WORKSPACE-APPLICATION.md`](docs/WORKSPACE-APPLICATION.md) — Workspace Hono app API, conversations/runs, catalog, memory.
- `glassbox.execution.v1` — Glass Box execution evidence; joined by `execution_id`.
- [`docs/ARTIFACTS.md`](docs/ARTIFACTS.md) — `mizan.artifact-reference` v1 cards/previews/delivery.
- [`docs/INTEGRATION-INTERFACES.md`](docs/INTEGRATION-INTERFACES.md) — provider registry, status, connection and adapter contracts.

## 10. Provenance

This file was renamed from `SPRINT_LOG.md`, whose working copy contained four
identical copies of the `mizan.workspace.v1` status/receipt JSON. It is consolidated
here into one canonical contract plus the surfaces, tokens and limits extracted from
the three WorkBuddy references stored in `docs/design/workbuddy/`.
