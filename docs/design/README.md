# Mizan voice gateway — design references

This folder organizes the UI design references for the voice gateway workspace
surfaces. The contract that governs them is [`../../design-contracts.md`](../../design-contracts.md).

## Index

| Document | Surface | Language / direction | Source |
|---|---|---|---|
| [`workbuddy/mizan-landing.html`](workbuddy/mizan-landing.html) | Public landing: truth/receipts, sources, principles, statuses, limits, customer voice access | Arabic RTL + EN | <https://www.workbuddy.ai/space/d/NU0gydpBbc5ZSQmTeEzxFq> |
| [`workbuddy/mizan-call.html`](workbuddy/mizan-call.html) | Visitor call lobby: voice launch, microphone check, QR and owner link preview | Arabic RTL + EN | New WorkBuddy export (2026-12-25) |
| [`workbuddy/mizan-workspace.html`](workbuddy/mizan-workspace.html) | Workspace execution ledger with queues, filters, drawer and guides | English | <https://www.workbuddy.ai/space/d/A58jOEE0SBCPeUm1eZBeXv> |
| [`workbuddy/mizan-conversation.html`](workbuddy/mizan-conversation.html) | Workspace conversation + unified ledger + inspector | Arabic RTL + EN | <https://www.workbuddy.ai/space/d/IRhuZliriwUtaNG50RbNWS> |

## How to use them

- These are standalone HTML/CSS/JS prototypes with sample D1-shaped rows. Open
  them in a browser directly; no server or build step is needed.
- Their projections and receipts are browser ports of `src/lib/workspace-contract.ts`
  (`mizan.workspace.v1`). Workspace prototype buttons preview operator flows and never
  call external APIs. The landing and call exports include a signed-session
  `GET /api/client/share-links` preview; without a session they stay on sample/local
  state and never write production data.
- The production implementation lives in:
  - `public/index.html`, `public/css/landing.css`, `public/js/landing.js`, `public/js/qrcode-generator.js` — public landing and customer voice share section
  - `src/lib/call-lobby-page.ts`, `public/css/call-lobby.css`, `public/js/call-lobby.js` — server-rendered `/call/:slug` visitor lobby
  - `src/lib/widget-script.ts` — official `/widget/<slug>.js` floating call widget
  - `public/workspace.html`, `public/js/workspace-app.js`, `public/js/workspace-executions.js`, `public/css/workspace.css` — workspace app, conversation and execution ledger
- For tokens, components and slots see [`../WORKSPACE-UI-SYSTEM.md`](../WORKSPACE-UI-SYSTEM.md).

## Contract at a glance

- Contract: `mizan.workspace.v1`
- Five authoritative D1 sources: `customer_messages`, `company_tasks`, `client_queries`, `booking_operations`, `owner_business_actions`
- Ten fixed statuses, five verified receipt kinds
- `execution.id` (`<kind>:<source id>`) joins Workspace, Glass Box (`execution_id`) and artifacts (`links.execution_id`)
- `tenant_scope` always comes from the signed session
- No message bodies, contact PII, credentials or model reasoning in the ledger

Full tables, invariants, limits and tokens are in [`../../design-contracts.md`](../../design-contracts.md).
