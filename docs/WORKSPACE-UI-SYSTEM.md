# Mizan Workspace UI system

Design tokens, shared primitives and extension slots for the authenticated workspace.
Implemented without a build step: `public/css/workspace.css`, `public/js/workspace.js`
(shared runtime) and `public/js/workspace-activity.js` (Glass Box activity view).
All of them are mirrored into the Worker by `npm run assets:sync`.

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
`window.MizanActivity` exposes `load()` (idempotent first load) and `reload()`.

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

## Glass Box data contract consumed by the activity view

Existing authenticated endpoints, unchanged:

- `GET /api/client/glassbox?kind=call|message|task|request[&before=<unix seconds>][&q=<opaque id>]`
  → `{tenant_scope, source_status:"available", operations:[Operation], truncated}`;
  a failed source returns `503 {source_status:"unavailable", operations:null}`.
- `GET /api/client/glassbox?kind=<kind>&id=<record id>` → detail with
  `operations`, `availability`, `owner_action_attempts`, `conversation`,
  `events`, `milestones`, `deliverable`, `tts_output_clips`, `mobile_gateway`,
  `duration_seconds`, `duration_basis`, `interaction_status`, `tenant_scope`.

`Operation = {operation_id, interaction_id, category, objective, state,
timestamp, outcome_code, receipt_ref, next_action}`.

Presentation rules:

- `state` and `outcome_code` are mapped to Arabic labels; unknown codes are shown
  verbatim (never hidden). Add new codes to `STATE_LABELS` / `OUTCOME_LABELS` in
  `workspace-activity.js` when the backend introduces them.
- `receipt_ref` is shown only as proof for that operation; its absence is stated
  as "لا يوجد إثبات تسليم". An approval is never rendered as delivery.
- `availability` values are shown with their caveats (partial, current key only,
  metadata only, not configured, …). Unknown values are shown raw.
- Pagination uses an inclusive `before` cursor plus client-side dedupe. If a page
  returns no new rows (ties on the same second), the UI stops and says so instead
  of looping.

## Extension slots for the other workstreams

- **Glass Box**: new operation categories, states and availability codes render
  without HTML changes; add label entries for Arabic copy. The activity view is
  read-only and has no approval controls, because the Glass Box API is read-only.
- **Confirmations**: use `MizanUI.confirm` for irreversible actions and render
  server-provided approval state (for example `pending_approval`,
  `awaiting_confirmation`, `expired`) as badges or task cards. Do not add a
  confirm button unless a real endpoint performs the action.
- **Artifacts**: render artifact text in `.ws-artifact-preview` (text only).
  Rich previews must be allowlisted renderers keyed by `kind`; never inject
  artifact HTML into the origin. Download links must point at an authenticated,
  tenant-scoped endpoint.
- **Streaming**: the support conversation polls (5s) and states that. If a
  streaming endpoint is added, render partial text in `.ws-turn` with an explicit
  "streaming" indicator and reconcile with the stored message; do not fake token
  streaming.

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

- No server push or SSE; no live token streaming in the workspace chat.
- No approval action from the Glass Box record view.
- No rich artifact rendering (HTML/PDF/image preview) yet; text artifacts and
  authorized downloads only.
- No client-side call recording or caller microphone storage.
