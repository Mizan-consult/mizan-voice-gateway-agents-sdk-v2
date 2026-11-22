# Mizan: foundation fixes and product expansion

Date: 2026-11-21. Source baseline: `7efb0bf63b0d3e40b5657c4e157ec8d4911dbe3b`.
Except for the clip fixes listed below, this document is an implementation backlog,
not a claim of shipped features or approval to deploy.

## Implemented in this review branch

- Resolve prerecorded text to its canonical group instead of the last identical take.
- Rotate recordings correctly; record each selection before selecting another in tests.
- Restrict Mizan business recordings to the agent's tenant `mizan-hq`.
- Use the current deployment's ASSETS only, with no silent production fetch from preview.
- Reconcile the registry against **70** actual WAV files. Previously it claimed 71,
  but `s20.wav` is absent. Remove the unavailable recording from the stock prompt;
  do not fabricate replacement audio or claim its listening approval.
- Test every registered asset, tenant isolation, exhaustion, retry and loader failures.

## Product decision

Own the Egyptian conversation, tenant permissions, confirmed actions, voice identity,
operator experience and evidence of outcomes. Connect replaceable providers for CRM,
calendar, ticketing, message delivery and payments. Keep the live call on Cloudflare.
Integrating Zoho does not require moving the platform to Catalyst. Background work
must not slow the audio path unless its result is needed for the current action.

Start with dental clinics. The first commercial proof is a consented conversation
that produces a provider-confirmed demo/appointment, visible to the operator with
an external reference and no duplicate side effects.

## Extend existing foundations

| Foundation | Existing implementation | Remaining work |
|---|---|---|
| Usage and quotas | operations and billing modules | Portal controls, reconciliation, separately selected payment provider |
| Weekly reports | Cron and stored snapshots | Portal views, optional delivery, correction/regeneration |
| Booking | Cal.com, Zoho and webhook adapters | Availability, OAuth refresh/revocation, reschedule/cancel, inbound synchronization |
| Human assistance | Durable Object pause/resume | Operator inbox and assignment; actual audio bridge is a separate telephony project |
| QA and knowledge gaps | Evaluator, simulation, version history | Review screen, draft suggestions, approval, regression scenarios |
| Privacy | Private form, encryption and guards | Actual data-flow review, retention/deletion, processor disclosures and live tests |

## Delivery sequence

| Priority | Deliverable | Acceptance evidence |
|---|---|---|
| P0 | Clip fixes | Automated gate and browser acceptance; review branch only |
| P0 | Real voice baseline | Staging Android/desktop calls; first audible response p50/p95, stage timings, errors and cost per completed conversation |
| P0 | Consistent Egyptian voice | Listening approval for stock and free responses; explicit fallback policy; no silent unapproved accent change |
| P0 | Streaming prototype | Guard completed text segments before speech; cancel generation/queued audio on interruption, pause or end; no private-contact or unconfirmed-action leakage |
| P1 | Operator workspace | Tenant-scoped requests, reports, calendar status, usage, pause/resume; honest pending/confirmed/failed states |
| P1 | Integration outbox | Durable tenant/operation key, duplicate prevention, backoff, dead-letter review and reconciliation of ambiguous outcomes |
| P1 | Complete booking lifecycle | Availability, chosen-slot reconfirmation, external reference, reschedule/cancel synchronization; real sandbox test |
| P1 | One CRM connector | Tenant opt-in, encrypted OAuth credentials, regional domains, refresh/revocation and duplicate-safe write |
| P2 | Notifications and billing | Opt-in delivery, usage settlement, sandbox payment/webhook reconciliation; distinguish quote, invoice and paid receipt |
| P2 | BYON phone bridge | Authenticated PBX/media bridge with permitted carrier; transfer/hangup and codec tests |

Do not advertise guaranteed <1.5-second latency, automatic phone transfer, complete
legal compliance, confirmed bookings or payment collection on mocked evidence.

## Build versus provider

| Capability | Mizan owns | Provider strategy |
|---|---|---|
| Egyptian voice | Persona, permissions, interruptions and measurements | Benchmark current stack against `agents/voice`; model availability does not prove Egyptian quality |
| Customer follow-up | Outcome/event model and operator experience | Zoho CRM upsert for Zoho customers; retain local follow-up for everyone else |
| Scheduling | Conversation, confirmation and operation ledger | Extend existing Zoho Bookings / Cal.com adapters rather than build a scheduler |
| Support | Handoff brief and status | Zoho Desk for help-desk customers; local inbox for small pilots |
| Office automation | Normalized events and status | Optional Zoho Flow/n8n adapter after outbox; verify account capabilities before selection |
| Zoho orchestration | Adapter contract and source of truth | Evaluate Catalyst Connections/orchestration only if useful; no required migration |
| Payments | Usage ledger and reconciliation | Select provider after checking Egyptian merchant onboarding, currency and refunds; do not build card processing |

No accounts, paid plans, credentials, provider writes or notifications are activated
here. Confirm API availability, quotas and pricing on the customer's actual plan.
Scope each remote ID and credential to its tenant. Share private-form contact data
only for the configured service and disclosed purpose, never through prompts/traces.

## Differentiating experiments

| Experiment | Behavior | Measurement / boundary |
|---|---|---|
| Task receipt | Show requested action, confirmed external reference or pending reason, and next step after the call | Confirmed outcomes, not just calls; extend existing operation state |
| Recover unfinished requests | Retain an incomplete request and offer explicitly opted-in follow-up | Recovered bookings; no unsolicited messages or inferred contacts |
| Fill cancelled appointments | Consented waitlist with preferred times; offer one available slot to one eligible customer at a time | Filled slots; atomic reservation, expiry, opt-out and provider confirmation |
| Employee handoff brief | Show verified request, collected slots, attempted actions and failure reason | Time to resolution; minimal curated summary rather than raw transcript export |
| Campaign attribution | Tenant-scoped campaign links with non-personal campaign codes tied to confirmed bookings | Cost per confirmed booking; revenue only from recorded sales evidence |
| Conversation release lab | Replay synthetic Egyptian scenarios against candidate prompts and voices | Compare accuracy, repetition, task completion and latency with isolated side effects |
| Knowledge drafts | Group unanswered questions and propose evidence-linked editable drafts | Owner approves every fact; no automatic publication of guesses or PII |
| Employee assistance mode | Suggest next steps to staff before allowing selected tasks to execute automatically | Accepted suggestions and errors; employee authorization before external actions |

Start with task receipts, campaign attribution and an operator inbox. They expose
business value before infrastructure expansion. The waitlist experiment follows
verified booking synchronization, not a request-only booking workflow.

## Official references checked on 2026-11-21

- https://developers.cloudflare.com/agents/agent-class/communication-channels/voice/
- https://www.zoho.com/crm/developer/docs/api/v8/upsert-records.html
- https://www.zoho.com/crm/developer/docs/api/v8/access-refresh.html
- https://www.zoho.com/bookings/help/api/v1/fetch-availability.html
- https://www.zoho.com/bookings/help/api/v1/reschedule-appointment.html
- https://desk.zoho.com/DeskAPIDocument

Experiments and sequencing are Mizan proposals, not claims that a provider supplies
the complete workflow out of the box.
