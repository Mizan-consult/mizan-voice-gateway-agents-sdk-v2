# Mizan Workspace UI system

Design tokens, shared primitives and extension slots for the authenticated workspace.
Implemented without a build step: `public/css/workspace.css`, `public/js/workspace.js`
(shared runtime) and `public/js/workspace-executions.js` (workspace executions,
Glass Box execution evidence and artifacts). All of them are mirrored into the
Worker by `npm run assets:sync`.

## Principles

- The server is the source of truth. The UI renders stored state, receipts and
  availability. It never invents tool activity, progress, approvals or results.
- Missing capability is shown as an explicit limitation, not simulated.
- Tenant scope always comes from the signed session; no UI code passes a tenant
  override.
- All external strings are rendered with `textContent` (or escaped where legacy
  code uses `innerHTML`). Generated HTML is never executed in the app origin.
- Arabic RTL is the default. Layout uses logical properties so an LTR document
  works without a mirrored stylesheet.

## Tokens

Scoped to `body:is([data-tour-context="client"],[data-tour-context="admin"])` and
`body[data-workspace-surface]` (the support conversation). Dark values apply when
`body[data-workspace-theme="dark"]` is set (the workspace runtime does this and
persists the choice in `localStorage["mizan-workspace-theme"]`).

| Group | Tokens |
|---|---|
| Type | `--ws-font`, `--ws-mono`, `--ws-text-2xs … --ws-text-display`, `--ws-leading` |
| Space | `--ws-1 … --ws-12` (4px base) |
| Radii | `--ws-radius-xs/sm/md/lg/xl/2xl/full` |
| Color roles | `--ws-bg`, `--ws-bg-soft`, `--ws-panel`, `--ws-panel-2/3`, `--ws-ink`, `--ws-ink-2`, `--ws-muted`, `--ws-faint`, `--ws-line`, `--ws-line-strong`, `--ws-brand`, `--ws-accent`, `--ws-accent-soft`, `--ws-gold`, `--ws-ok`, `--ws-warn`, `--ws-danger`, `--ws-info`, `--ws-neutral` (each status has a `-soft` companion) |
| Elevation | `--ws-shadow-1/2/3`, `--ws-focus` |
| Motion | `--ws-ease`, `--ws-dur-fast`, `--ws-dur`, `--ws-dur-slow` |
| Layers | `--ws-z-sticky/drawer/overlay/dialog/toast` |

Legacy `--primary`, `--secondary`, `--bg`, `--surface`, `--border`, `--text*` are
mapped onto these tokens for client/admin pages, so older markup follows the theme.

## Shared runtime (`window.MizanUI`)

- `MizanUI.toast(message, {tone: "neutral"|"ok"|"warn"|"danger", timeout})`
  creates a polite live region and returns `{dismiss}`.
- `MizanUI.confirm({title, message, confirmLabel, cancelLabel, tone})` opens a
  native `<dialog>` and resolves `Promise<boolean>`. This is the confirmation slot
  for destructive or irreversible actions; never auto-confirm.

`window.MizanWorkspace` keeps `loadAnalytics()` and `closeMenu()`.
`window.MizanExecutions` exposes `load()` (idempotent first load of both slots)
and `reload()`.

## Components

| Purpose | Markup |
|---|---|
| Tool / operation card | `<details class="ws-op" data-state="executing">` with `.ws-op-cat`, `.ws-op-title`, `.ws-op-side`, `.ws-op-body` |
| State badge | `.ws-badge[data-tone="ok|warn|danger|info|neutral|brand|gold"]` |
| Artifact card | `.ws-artifact` > `.ws-artifact-head`, `.ws-artifact-body`, `.ws-artifact-preview`, `.ws-artifact-actions` |
| Approval card | `.sp-proposal` (support) / `.ws-dialog` via `MizanUI.confirm` |
| Evidence / source panel | `.ws-evidence > li[data-state="available|partial|unavailable"]` |
| Conversation | `.ws-conversation` > `.ws-turn[data-speaker="caller|mizan"]` |
| Execution timeline | `.ws-timeline > li[data-tone="ok|warn|danger|info"]` |
| Task card | `.sp-task[data-state="queued|running|review|approved|published|failed|blocked|…"]` |
| Key/value facts | `.ws-kv-grid` (`dl > div > dt + dd`) |
| Code / IDs | `.ws-code`, `.ws-mono`, `.ws-bidi`, `.ws-ltr`, `<bdi>` |
| Feedback | `.ws-alert[data-tone]`, `.ws-empty`, `.ws-skeleton`, `.ws-progress` |
| Controls | `.ws-btn[data-variant=primary|secondary|ghost|danger][data-size=sm|icon]`, `.ws-segmented`, `.ws-chip`, `.ws-toolbar`, `.ws-search` |

## Activity page: two linked execution slots

`public/js/workspace-executions.js` renders two independent slots in
`public/client.html`. They never merge into one list, and neither depends on the
legacy Glass Box Operation list. Legacy call/task detail panels may keep using
`/api/client/glassbox?...`.

### `workspace-executions` slot - `mizan.workspace.v1`

- `GET /api/client/workspace/executions?kind=&before=&limit=` →
  `{contract, tenant_scope, generated_at, source_status, sources, executions[], next_before}`.
  `source_status` is `available | partial | unavailable`; an unavailable source is
  shown as unavailable, never as zero. `sources` reports each kind.
- `GET /api/client/workspace/executions/<kind>:<source id>` →
  `{contract, tenant_scope, generated_at, execution, events, events_status}`.
  `events_status` is `available | truncated | not_retained | unavailable`;
  `not_retained` means no history is stored, not that nothing happened.
- `execution` fields rendered: `id`, `kind`, `status`, `native_status`,
  `status_source`, `status_semantics`, `receipt`, `interaction`,
  `customer_linked`, `created_at`, `updated_at`, `next_action`, `links`,
  `extensions`. `status` is the documented projection and the UI's source of
  truth; `native_status` is shown untouched beside it.
- A receipt proves only what its `kind`, `source` and `meaning` state. A
  provider receipt is not recipient delivery, and a missing receipt is shown as
  missing rather than inferred from an approval.
- Pagination is keyset through the server's `next_before` cursor
  (`<updated_at>.<execution id>`), not a client-computed timestamp.

### `glassbox-executions` slot - `glassbox.execution.v1`

- `GET /api/client/glassbox/executions?exec_kind=all|tool|task|queue|subagent&id=&before=`
  → `{schema_version, tenant_scope, generated_at, source_status, events[], truncated}`.
  The endpoint accepts `exec_kind`, `id` (exact event or trace id) and `before`
  (epoch seconds); it does not take a `limit`.
- Rendered fields: `event_id`, `trace_id`, `parent_event_id`, `execution_id`,
  `product`, `kind`, `operation`, `status`, `outcome_code`, `recovery`,
  `occurred_at`, `evidence`, `attempt`, `provider`, `result_refs`,
  `artifact_ids`, `redactions`.
- `source_status` is shown per kind (`available | partial | unavailable`).
  Unavailable is not an empty history. `truncated` enables the `before`
  (epoch seconds) cursor.
- The slot shows execution evidence only. It never requests or displays private
  reasoning, prompts, tool arguments, credentials or raw provider payloads, and
  the API does not return them.

### Join keys across the three contracts

- `execution.id` (`mizan.workspace.v1`) = `event.execution_id`
  (`glassbox.execution.v1`) = `artifact.links.execution_id`
  (`mizan.artifact-reference` v1).
- Opening a workspace execution loads matching Glass Box events
  (`event.execution_id === execution.id`) and matching artifacts
  (`artifact.links.execution_id === execution.id`, plus
  `execution.links.artifact_ids` and `event.artifact_ids`).
- `trace_id` and `parent_execution_id` group related work; an absent value
  means "not linked", never "unrelated".

### Artifacts - `mizan.artifact-reference` v1

- `GET /api/client/artifacts?limit=&before=` →
  `{contract, version, tenant_scope, artifacts[], truncated, sources}`;
  `sources` is `{tasks, messages}` with `available | not_authorized | unavailable`.
- `GET /api/client/artifacts/<id>` → `{artifact, links}`;
  `GET …/card` returns the standalone card fragment; `GET …/preview` returns
  inline sandboxed HTML; `GET …/content` downloads the file;
  `POST …/deliver` accepts `{channel:"email", to, subject?}`.
- The card fragment is fetched as text and placed in `<iframe sandbox>` with no
  `allow-scripts` and no `allow-same-origin`. Previews use the same empty
  sandbox against `/preview`; artifact HTML is never injected into the app
  origin.
- Download is a parent-origin link to the authenticated `/content` route.
  Email delivery is a real form that POSTs to `/deliver` and reports provider
  acceptance separately from recipient delivery. Controls that cannot work are
  rendered as explicit unavailability text, never as dead buttons.
- Unknown ids, other tenants' ids and guessed ids all read as the same
  "unavailable" state (the API returns 404 for all of them).

## Workspace application shell (`public/js/workspace-app.js`)

`public/workspace.html` + `public/js/workspace-app.js` +
`public/css/workspace-app.css` implement the authenticated `/workspace`
application with the same tokens and primitives:

- **Shell/navigation:** route hash (`#home`, `#chat`, `#search`, `#tasks`,
  `#glassbox`, `#files`, `#knowledge`, `#tools`, `#skills`, `#agents`,
  `#memory`, `#voice`, `#settings`), bilingual Arabic RTL / English LTR labels
  via `data-i18n` and `data-i18n-aria`, and a mobile drawer (`aria-controls`,
  `aria-expanded`, focus trap, Escape close with focus restore, `inert` main).
- **Chat:** catalog-driven agent selector (unavailable agents disabled with
  their reason; shared-runtime note), conversation agent badge, messages,
  run notice, activity timeline (`timeline activity-list`) with evidence chips
  and task-proposal confirmation actions, idempotent send retry reusing
  `client_message_id`, explicit cancel and reconnect state. Run history is
  hydrated from stored events (`/runs/:id/history`) and live updates come from
  stored-event SSE.
- **Tasks:** owner-scoped chat run list with state filter and "load more"
  keyset pagination, run detail (`kv`, stored activity/task actions) beside
  the existing unified execution record and Glass Box evidence.
- **Search / Knowledge:** debounced text search with scope select, stale
  response guard and explicit "text mode, not semantic" copy; knowledge list
  with add/edit forms. Delete and upload are displayed as unsupported.
- **Files:** artifact list with source availability chips, "load more",
  detail pane with metadata/checksum/source/verification, sandboxed card and
  preview iframes (`sandbox=""`, `referrerpolicy="no-referrer"`), text preview
  via `<pre>` + `textContent`, email delivery form only when supported, and an
  explicit "file upload not available" notice.
- **States and a11y:** `role="status"`/`aria-live` for loading and run state,
  `role="alert"` for failures, visible `:focus-visible` rings, 44px coarse
  pointer targets, `dir="auto"` text inputs, LTR isolation for ids/emails, and
  logical properties for RTL/LTR layout.

## Extension slots for the other workstreams

- **Glass Box**: new status, recovery, evidence and source-state codes render
  without HTML changes; add Arabic label entries in `workspace-executions.js`.
  The execution slots are read-only and have no approval controls, because the
  Glass Box API is read-only.
- **Confirmations**: use `MizanUI.confirm` for irreversible actions and render
  server-provided approval state (for example `pending_approval`,
  `awaiting_confirmation`, `expired`) as badges or task cards. Do not add a
  confirm button unless a real endpoint performs the action.
- **Artifacts**: metadata is rendered from the reference; the card fragment and
  the preview are isolated in `<iframe sandbox>` without `allow-scripts` or
  `allow-same-origin`, and artifact HTML is never injected into the origin.
  Download links point at the authenticated, tenant-scoped `/content` route and
  email delivery only exists when the reference says it is supported.
- **Streaming**: the `/workspace` chat consumes the stored-event SSE stream
  (`/api/client/workspace/runs/:id/events`) with `Last-Event-ID`/`after`
  resume and sequence deduplication; it hydrates stored history on open and
  reconciles the final message from storage, showing explicit
  working/reconnecting/failed/cancelled states. The support conversation polls
  (5s) and states that. Do not add simulated progress or fake token streaming.

## Accessibility

- Skip link to `#main-content`; the drawer traps focus, restores it, and sets
  `inert` on the background.
- Visible `:focus-visible` ring on every control; native `<details>`, `<dialog>`,
  `<summary>` semantics; `aria-pressed` on toggles; `role="status"`/`aria-live`
  for async state; `aria-busy` on loading regions and buttons.
- Touch targets are at least 44px where the pointer is coarse.
- `prefers-reduced-motion` disables shimmer/spinner/slide animation.
- Tabular numbers and IDs are isolated LTR (`<bdi>`, `.ws-mono`, `.ws-num`).

## Not supported (shown honestly)

- The support conversation has no server push/SSE and polls instead; the
  `/workspace` chat uses stored-event SSE with explicit reconnect, never
  invented progress.
- No approval action from the Glass Box record view.
- No knowledge delete or document upload in the Workspace UI; no artifact
  upload (files come from executed tasks/messages).
- No PDF, image or audio rendering inside the artifact card; HTML artifacts
  render only through the sandboxed `/preview` frame, never in the app origin.
- Email delivery reports provider acceptance only; recipient delivery is not
  claimed, and the control is absent when the reference says email is
  unsupported.
- No client-side call recording or caller microphone storage.

## Design references

- [`design/README.md`](design/README.md) indexes the three WorkBuddy design
  references replicated under `docs/design/workbuddy/` (landing, workspace
  execution ledger, conversation + ledger).
- [`../design-contracts.md`](../design-contracts.md) holds the canonical
  `mizan.workspace.v1` contract, statuses, receipt kinds, invariants, declared
  limits and design tokens shared by the prototypes and this UI.
