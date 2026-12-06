# Mizan UI completeness — source inventory and acceptance contract

Baseline main: 14153fb435855943ef9c8db3c8f0b7c483e8101a (2026-12-06). This is a source inventory, NOT a claim of live functionality. PR #94 adds mobile device management and must be reviewed alongside this work. #91 contains conflicting parallel registry and must not be merged wholesale. GitHub Actions credit is unavailable; run local release gates before release.

| Surface | Existing capabilities to preserve and verify | Evidence/risks |
|---|---|---|
| Public website, about/privacy/terms, login, offline/PWA | service descriptions, pricing offers, quotes, authentication, sharing, branding, privacy, public call demo, SW | verify actual links, quote intake, mobile, no invented availability/prices |
| Client overview | call counts, volume, top questions, recent calls, status, onboarding | metrics must reconcile to same tenant D1; empty is not zero when request failed |
| Clients and requests | contact list, filtering/export, follow-up status | distinguish call, contact, inquiry, callback, complaint, local booking, confirmed booking; test consent and duplicates |
| Calls | list, filters, details, transcript, session export, contact workflow | verify close/hangup, redaction, real session IDs, no cross-tenant access |
| Knowledge | view/search/add/edit and any existing deletion | validate API, tenant scope, actual persistence and retrieval |
| Performance/reports | prompt layers, quality and latency, call outcomes, reports | evidence-based metrics, label unavailable; do not change fixed persona |
| Billing | plan and metered call usage | no fake invoices, payment collection or entitlement; separately test existing billing review paths |
| Zoho | CRM, Desk, Bookings, manual export, auto CRM opt-in, reconciliation, availability, OAuth setup, billing approval backend | missing OAuth must retain local data; provider confirmation separate; auth flow requires consent/config |
| Settings | voice config, tenant instructions, greeting, fixed persona | preserve voice and accent, not tenant-editable identity; test actual effective settings |
| Links | share link, embed code, QR, clipboard, social | test direct and embedded call admission, origin and tenant isolation |
| Search | text and recent internal lookup | no false semantic search claim; tenant-scoped data and safe rendering |
| Notifications | #93 open follow-up dialog | verify open/closed, failure, real counts; not push notifications; booking/device events may need additional integration |
| Platform admin | global metrics, tenant listing/create, fixed persona, industry guards, search, quote requests | check current admin role, real persistence, suspend behavior, no tenant data leakage |
| Support and company operations | assistant chat, team tasks/approvals, WhatsApp, Messenger, Telegram routes, business skills | verify capability flags, channel setup, actual permission and safe manual fallback |
| Learning review | reviewed suggestions, approval/rejection and safe prompt updates | verify no raw PII, no automatic unsafe learning |
| Mobile gateway | HMAC device auth, heartbeat, enrollment/rotate/revoke, event log, one call per device; #94 UI | preserve existing registry, test actual Android pairing, no live-transfer claim; callback acknowledgment outstanding |
| Voice runtime | STT/TTS providers, fallback, streaming, language choice, interruption, private contact, SIP lab, recordings/clips, session recovery, tracing, quotas | test existing contracts; real phone/browser acceptance separately; no claims based solely on mock tests |

## Workflow
1. Capture baseline using scripts/ui-inventory.mjs; inspect generated UI plus dynamic handlers and server routes. Add a row for every newly discovered feature and maintain exact old-to-new mappings.
2. Establish clean local build and test baseline before changes. Install Chromium with the existing locked Playwright version. Audit pages on desktop/mobile using synthetic tenants. Keep screenshots/logs free of secrets.
3. Fix functional failures before visual polish, in small commits. Maintain loading/empty/error/denied states. Use existing CSS tokens; borrow upstream MIT components only where they improve outcomes, after license/version review.
4. Run assets sync, inventory check, full release gate, browser/Zoho/company tests; add missing cases for notifications, device enrollment, all controls and tenant boundaries. Any mocked pass is not a live provider pass.
5. Deliver a matrix marking source, test, deployed, live verified, blocked and regression. No removal without documented equivalent or owner decision. No merge or deploy while gate is red.

## Upstream references (not installed by this branch)
- https://github.com/tabler/tabler — component reference
- https://github.com/nextlevelbuilder/ui-ux-pro-max-skill — design skill
- https://github.com/addyosmani/agent-skills — frontend engineering skill
- https://github.com/anthropics/skills — frontend-design and webapp-testing
- https://github.com/cloudflare/skills — Workers / D1 guidance
- https://github.com/microsoft/playwright-cli — browser automation
- https://github.com/dequelabs/axe-core — accessibility
- https://github.com/tabulator-tables/tabulator and https://www.chartjs.org/ — optional data view components
- Better Auth, SaaS starter projects: architectural reference only; do not replace current auth/schema.
Pin and review third-party code and license before installation. Avoid executing unreviewed skill installers or fetching secrets. Use existing project dependencies first.
