# Mizan Workspace application

Status: implemented as a Hono application mounted inside the existing
`mizan-voice-gateway` Worker, with the workspace experience work on branch
`work/workspace-experience-20261216`. No production deploy was made and none is
authorized by this document.

## What this is

The Workspace is the authenticated business surface for owners and teams: it
holds persistent conversations with Mizan, streams the agent's real execution,
exposes the executions/Glass Box/artifacts that already exist, and manages
scoped memory. It is not a second agent runtime. Chat runs use the same Mizan
identity, the same runtime context, the same authorized owner tools and the
same task/approval contract as the existing support conversation.

## Architecture

- **HTTP framework:** [Hono](https://hono.dev) 5 (`src/lib/workspace-app.ts`).
  The Worker entry (`src/index.ts`) is unchanged apart from routing
  `/api/client/workspace*` into the Hono app. Replacing the whole 2,000-line
  entry with Hono would have been an unrelated, high-risk rewrite of working
  voice and webhook routing, so the application this mission builds is the
  Hono surface and the existing runtime is preserved.
- **Agent runtime:** the existing `prepareSupportTurn` in `src/lib/support.ts`
  (MIZAN identity, runtime context, `ownerTools`, task proposals, approvals).
  It was extracted from `generateSupportReply` so the stored reply and the
  streaming run share one prompt source. The streaming executor uses
  `streamText` from the AI SDK already used by the voice agent.
- **Persistence:** D1 (`migration-034.sql`). No new KV, queue or R2 resource.
- **Voice, Glass Box, artifacts, Zoho:** pre-existing modules, reused through
  their existing APIs; nothing was rebuilt.

```
Browser (/workspace)
   │  JSON + SSE (session cookie)
   ▼
Worker entry ──► Hono Workspace app (workspace-app.ts)
                    ├── conversations/runs (workspace-conversations.ts)
                    │      └── prepareSupportTurn ──► ownerTools ──► existing services
                    ├── memory (workspace-memory.ts)
                    ├── catalog (workspace-catalog.ts)
                    └── legacy workspace contract (workspace.ts)
```

## API

All routes are under `/api/client/workspace` and require the signed portal
session. Tenant and user always come from that session. Membership, role and
tenant status are re-read from D1 on every request.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/home` | Counts and links for the workspace home |
| GET | `/catalog` | Registered tools, skills, agents and integrations |
| POST | `/prospect-questions` | Generate a persona question bank (admin only) |
| POST | `/conversations` | Create a private conversation; optional `agent` must be available in the catalog (400 malformed, 409 `{error, reason}` unavailable) |
| GET | `/conversations?before=&limit=&q=` | List/search, keyset pagination |
| GET | `/conversations/:id` | Conversation + latest run (resume) |
| PATCH | `/conversations/:id` | Rename / archive |
| GET | `/conversations/:id/messages?before=&limit=` | Cursor-paginated history |
| POST | `/conversations/:id/messages` | Submit `{body, client_message_id}` idempotently |
| GET | `/runs?before=&limit=&state=` | Owner-scoped run list; keyset cursor `<created_at>.<run id>`, optional state filter |
| GET | `/runs/:id` | Run state |
| GET | `/runs/:id/history?after=&limit=` | Stored run events as JSON for activity/receipt rendering |
| GET | `/runs/:id/events` | SSE stream with `Last-Event-ID` replay (also accepts `?after=`) |
| POST | `/runs/:id/tasks` | Confirm a stored `task.proposed` event `{event_seq}` through the owner-task contract |
| POST | `/runs/:id/cancel` | Cooperative cancellation |
| GET/POST | `/memory` | List/create scoped memory |
| POST | `/memory/share` | Owner-only sanitized promotion to global |
| DELETE | `/memory/:id` | Delete where the actor could create it |
| GET | `/`, `/contract`, `/executions…` | Existing `mizan.workspace.v1` endpoints, unchanged |

### Run lifecycle

1. `POST messages` inserts the user message and the run. The unique index on
   `(conversation_id, client_message_id)` and on `(conversation_id,
   idempotency_key)` make a retried POST return the first message and run
   (`duplicate: true`), never a second one.
2. The executor claims the run with `UPDATE … WHERE state='queued'`; a second
   executor loses the claim and does nothing.
3. The turn streams into an assistant message. Every event (`message.delta`,
   `tool.started`, `tool.completed`, `tool.failed`, `task.proposed`,
   `outbound.proposed`, `messenger.proposed`, `task.observed`, `report.ready`,
   `approval.requested`, `run.completed|failed|cancelled`) is written to
   `workspace_run_events` before it can be read.
4. SSE only tails stored events. Reconnecting with `Last-Event-ID` replays the
   missing ones: no re-execution, no duplicate message.
5. Cancellation stores `cancel_requested`, aborts the in-isolate stream, and is
   finalized as `cancelled` at the next checkpoint (partial text is kept with an
   explicit cancelled state). A run in another isolate stops at that checkpoint.
6. Tool inputs are never stored in run events. Tool results are reduced to a
   whitelist of scalar evidence fields; the canonical sanitized records remain
   in Glass Box.

Timeouts: 45 s per run, 120 s per SSE connection (the browser reconnects).

## Memory

`workspace_memory` rows belong to exactly one scope. Access is decided
server-side from the session and rechecked membership:

| Scope | Read | Write |
| --- | --- | --- |
| `global` | any active member | platform owner only |
| `owner` | the owner user who owns the row | same |
| `tenant` | admins of that tenant | admins of that tenant |
| `customer` | admins of that tenant (subject required) | same |
| `task` | the conversation's owner | same |

Owner-private memory is never returned to a tenant. One tenant's memory is
never returned to another. The agent prompt receives a bounded JSON block of
only readable scopes (global, owner for the owner, tenant, task), labelled as
data and not instructions. Customer-scope memory is never auto-injected:
conversations have no customer subject link, so there is no authorization to
put it in a prompt. Sharing to global is an explicit owner action that stores
newly supplied sanitized text only; the source row is not copied.

Each row also has a memory class (`conversation_state`, `task_context`,
`preference_inferred`, `long_term`, `preference_explicit`, `tenant_knowledge`,
`platform_policy`) that fixes its allowed scope, retention window and
precedence rank. Contradictions resolve deterministically: platform policy
outranks tenant knowledge, which outranks user preferences; explicit
corrections outrank inferred ones; newer explicit instructions win at equal
rank and scope. Equal-rank contradictions that are not explicit instructions
are marked contested and excluded from prompts until a human resolves them.
Every mutation appends metadata (action, actor, source, revision, content
hash) to `workspace_memory_revisions`; content is never copied there.

`POST /api/client/workspace/memory/purge` deletes by id, user, tenant, class or
retention class and returns a receipt (`GET /memory/receipts[/:id]`) with the
deleted ids and hashes, `deletion_status`, `propagation_status` and a separate
`backup_expiry_at`. `GET /memory/policy` publishes the class policy, and
`POST /memory/:id/verify` revalidates an inferred preference.

## Prospect-question pipeline

`src/lib/prospect-questions.ts` runs five stages over real D1 facts:

1. **collect_facts** - tenant profile, knowledge entries, calls since Cairo
   midnight, open requests, task states, confirmed bookings, pending
   approvals, Zoho/channel/Telegram configuration and Glass Box volume. Each
   source independently reports `available` or `unavailable`; none can fail
   the pipeline or leak another tenant's rows.
2. **generate** - bilingual (ar/en) templates for six personas: page visitor,
   existing customer, tenant administrator, platform owner, employee and
   developer/integrator. Only the tenant's own business name is interpolated.
3. **classify** - every question names its expected source (knowledge, calls,
   integrations, workspace API, policy…) and an expectation:
   `answerable` (the source exists now), `needs_data` (setup or identity is
   missing, so Mizan must ask or say it cannot verify) or `outside_scope`.
4. **dedupe** - stable ids `<persona>.<topic>.<language>`.
5. **summarize_coverage** - per-persona totals and the non-answerable gaps.

The owner persona is platform-owner only; tenant admins can request the other
personas. It is exposed at `POST /api/client/workspace/prospect-questions`
(tenant admins and the platform owner) and in the `/workspace` "Prospect
questions" view with a JSON export. No model is called, so no question is
presented as an answer Mizan already gave.

## Identity

One identity is used everywhere: Mizan, Egyptian Arabic by default with full
English, controlled centrally (`MIZAN_IDENTITY` / `mizan-persona.ts`). Tenants
cannot override it. Specialized agent profiles in the catalog differ in
responsibility only and run on the same runtime; delegation uses
`company_tasks.parent_id`.

## Frontend

`/workspace` (`public/workspace.html`, `public/js/workspace-app.js`,
`public/css/workspace-app.css`) is a no-build vanilla application consistent
with the existing UI system (`workspace.css` tokens, no React/Vite pipeline in
this Worker repository). It supports Arabic RTL and English LTR, responsive
sidebar, persistent conversations with search, SSE streaming with cancel and
reconnect, older-message pagination, executions, Glass Box evidence, artifacts,
tools/skills/agents, memory and settings. Every panel reads a real endpoint;
unavailable sources are shown as unavailable rather than as empty data.

### Workspace experience behavior and limits

- **Agent selection:** a new conversation shows the catalog agents. Unavailable
  profiles are disabled and display their real discovery reason; the purpose and
  the note that all profiles share one Mizan runtime are visible. The selected
  id is sent on conversation creation and stored on the conversation. The
  current executor does not switch behavior based on `conversation.agent`: the
  choice is stored metadata and the turn runs on the shared Mizan runtime. If a
  create request returns 409 (agent became unavailable), the UI falls back to
  `mizan`, refreshes the catalog and reports the failure. Existing conversations
  with unknown/unavailable agent ids still render safely.
- **Run activity, evidence and recovery:** opening a conversation hydrates
  stored events from `GET /runs/:id/history` and resumes live SSE from the last
  stored sequence. Streamed/stored events are deduplicated by sequence and by
  fallback payload for terminal events without ids. Tool-completed evidence
  scalars are rendered as chips; no progress or tool activity is simulated.
  Failed runs show the stored `error_code` (or the explicit "no failure code"
  text) and a link to Tasks. Cancelled/interrupted runs show their warning
  state. Reloading a running conversation reuses the stored assistant message
  and only tails new events.
- **Task proposals:** a stored `task.proposed` event renders its brief and a
  Confirm action for `start` or `retry`. The button posts only `{event_seq}`;
  the server reads the proposal payload from the stored event, never from the
  client. 403 (tenant/role setup not allowed), 409 (task no longer eligible or
  limit reached) and other failures are shown inline as errors, not success.
  Other proposal events (`outbound.proposed`, `messenger.proposed`,
  `approval.requested`) state that confirmation is not available from
  Workspace.
- **Idempotent send/retry:** a failed send keeps the text and pending
  `client_message_id` in memory and shows an explicit Retry action. Retrying
  reuses the same id, so the server's unique index deduplicates without a
  second message or run; starting a new message gets a new id.
- **Search:** `/api/client/search` in text mode only. The form validates 2–120
  characters, debounces input (350 ms), ignores stale responses with a request
  sequence guard, shows loading/empty/error states, and links knowledge hits to
  their entry. Call hits state that full details remain in the Portal call log;
  semantic search is explicitly not claimed.
- **Knowledge:** lists, adds (`POST /api/client/knowledge`) and edits
  (`PUT /api/client/knowledge/:id`) entries. The employee-role 403 gate is shown
  as "not available for your role". Deletion and document upload are not
  supported in this UI and are stated as limitations.
- **Files & deliverables:** the list shows artifact kind, mime, size,
  verification, source, execution link and email capability, plus owner source
  statuses (`available | not_authorized | unavailable`). Selecting an artifact
  loads `/artifacts/:id` and `/card`: the card HTML is placed only in an
  `<iframe sandbox="" referrerpolicy="no-referrer">` via escaped `srcdoc`.
  Preview fetches `/preview`; HTML previews use the same empty sandbox, text
  previews use `textContent` in a `<pre>`. Email delivery is shown only when
  `delivery.supported` includes `email`; the form POSTs `/deliver` and reports
  the returned outcome (`state`, provider acceptance, `delivery_confirmed:
  false` unless true, code, retryable, note) for 202/429/503/502 and surfaces
  plain errors. File upload is explicitly not available.
- **Tasks:** `#tasks` shows owner-scoped chat runs (state filter, keyset
  "load more", run detail with stored event history/evidence/task actions and a
  conversation link) alongside the existing unified execution record and
  Glass Box slots. Concurrent failures are isolated so one unavailable source
  does not hide the other.
- **Mobile, RTL/LTR and accessibility:** the shell uses `aria-controls`,
  `data-i18n-aria` for menu/nav/rail landmarks, a focus-trapped mobile drawer
  with `inert` main content and Escape focus restore, visible focus rings,
  logical CSS properties for RTL/LTR, coarse-pointer 44px targets, live regions
  for status/errors, and reduced-motion handling. Composer and knowledge text
  inputs use `dir="auto"`; emails and identifiers stay LTR.

## Security

- Tenant and user from the signed session; no tenant field is accepted.
- Membership/role/status rechecked per request; conversations are private to
  their owner.
- CSRF origin check and JSON content-type on mutations; 8 KB request cap comes
  from the existing Worker entry.
- 200 user messages per user per 24 h (the per-conversation limit still applies
  inside the agent).
- All dynamic text is escaped; artifact previews are sandboxed iframes.
- No credentials, raw provider payloads or caller data in events.

## Not implemented / requires a later migration

- Token-level streaming was implemented against the AI SDK `streamText`
  interface, but was not executed against a live model in this environment
  (no provider credentials). Storage, replay, idempotency, cancellation of
  queued runs and executor claim-once behavior were executed.
- Agent profiles are stored conversation metadata on the shared Mizan runtime;
  the executor does not yet alter its turn behavior from `conversation.agent`.
  Delegation remains `company_tasks.parent_id`.
- Knowledge UI does not support delete or document upload (the existing API has
  list/add/edit routes only); employees receive the existing 403 gate. Use the
  Portal for file management.
- Artifact listing has no compound keyset cursor: `before` filters
  `created_at < before`, and the UI computes `before` from the earliest loaded
  `created_at`. The UI filters duplicate ids and stops when a page adds nothing,
  but artifacts sharing that exact second at a page boundary can be skipped.
- Task proposal confirmation requires `COMPANY_OPERATIONS=enabled`, a role with
  the `workflow` capability (tenant/platform admin), a stored complete proposal
  and task capacity/eligibility. Backend tests cover 403/409/404 and the
  queued/retry paths; the UI displays those failures explicitly.
- Email delivery reports mail-transport acceptance only; recipient delivery is
  never asserted (`delivery_confirmed` stays `false` unless the transport
  proves otherwise).
- Live Zoho CRM/Desk acceptance requires provider credentials and an isolated
  test organization; no live provider write was performed or claimed.
- Customer-scope memory exists in storage/API but is not auto-injected into a
  conversation because conversations have no customer subject link yet.
- Memory retention follows the class window; tenant knowledge and platform
  policy stay until their owner deletes them. Expired memory and conversation
  records are cleaned by the existing scheduled retention job.
- Memory deletion receipts cover `workspace_memory` only. Other stores (call
  transcripts, CRM summaries, learnings, tenant knowledge entries) have their
  own retention and no deletion-receipt endpoint.
- Cross-repository shared contracts (`Mizan-unified`) were not imported; this
  repo's versioned contracts are reused without a new cross-repo dependency.
- Browser E2E could not run in this environment because the Playwright Chromium
  binary is not installed. Verification uses backend D1 tests, static UI
  invariants, asset sync checks and the offline Worker bundle check; no browser
  execution is claimed.
- `npm test` on this branch has one failure in
  `tests/knowledge-center-mansoura.test.mjs` ("no price is invented: nothing is
  stored"). The same failure reproduces from a clean `origin/main` archive
  (`c5b7f43`), so it is pre-existing and unrelated to the workspace changes.

## Local checks

```sh
npm run assets:sync
npm run assets:check
npm run typecheck
npm run bundle:check
node --import ./tests/ts-register.mjs --test tests/workspace-app.test.mjs
node --test tests/ui-static.test.mjs
npm test                     # pre-existing knowledge-center-mansoura failure only
```
