# Dummy test-call cycle: flow, entry points and proof

This document describes one local, dummy cellular call cycle from call setup to
CRM/Desk receipts and Glass Box evidence. Nothing here requires a live Zoho
account, a production Worker, a real phone or caller audio. All provider HTTP
calls in the proof test are mocked.

## Entry points and call flow

| Step | Entry point / code | What is persisted or returned |
|---|---|---|
| Device enrollment and control auth | `/api/client/voice-devices` (portal), `/api/voice/device/{heartbeat,call,end,event}` (`src/lib/voice-devices.ts`) | Tenant-derived device identity, HMAC-authenticated control requests, single-use nonces. The body never chooses the tenant. |
| Call reservation and ticket | `POST /api/voice/device/call` (`reserveDeviceCall` in `src/lib/voice-devices.ts`) | Reuses `voice_admissions` and capacity limits, creates a single-use voice ticket and the WSS path `/agents/mizan-voice-agent/{slug}?session_id=...&call_token=...`. |
| Voice session | WebSocket ingress in `src/index.ts` / `Agent` in `src/agent.ts` | Real-time dialogue runs on the existing Mizan Voice runtime. Cellular calls disable transcript persistence, private contact forms and learning; caller microphone audio is never stored, and optional outgoing Mizan TTS archiving stays disabled by default. |
| Device events | `POST /api/voice/device/event` -> `recordDeviceEvent` | Allowlisted event types only (`call_answered`, `call_ended`, `call_missed`, `provider_error`, `handoff_requested`, etc.). Free-form `outcome`/`detail` are scrubbed with `safeText` and are not projected into Glass Box call evidence. `handoff_requested` is a callback request for operator review, not a live transfer. |
| Call close | WebSocket close / end path in `src/agent.ts` -> durable background outbox -> `processBackgroundMessage` in `src/lib/background.ts` | `end_session` closes the server session (`call_sessions`), releases capacity, updates the outcome fields, records call evidence and settles a confirmed private contact. Delivery is idempotent; an `end_session` redelivery repairs admission/usage without duplicating the session. |
| Provider writes (explicit, owner-approved) | Owner proposal/approval in `src/lib/owner-actions.ts` (`/confirm <proposal-id>`) or `POST /api/client/sessions/:id/zoho/{crm,desk}` with `{"confirm":true}` | `zoho_exports` has one durable row per `(tenant_slug, service, session_id)`. A provider write claims the row before contacting Zoho. Repeated approval/export calls replay the saved receipt instead of writing again. Ambiguous results stay `pending` for explicit reconciliation; they are never blindly auto-retried. |
| Evidence | `/api/client/glassbox?kind=call&id=...`, `/api/admin/glassbox?tenant=...&kind=call&id=...`, `/api/.../glassbox/executions` | Glass Box exposes tenant-scoped, privacy-safe operation and execution evidence: tool name/operation, status, provider reference and failure/recovery classification, without tool arguments, transcripts, caller PII, audio or credentials. |

## Explicit outcome separation

Mobile Glass Box evidence (`src/lib/glassbox-mobile.ts`) returns
`outcome_classification` alongside the existing fields. Classification is
conservative and never invents a transfer or a business result:

- `completed`: the server session ended with `end_reason='completed'`.
  This proves only the server session outcome, not that a CRM/Desk/business
  action succeeded.
- `failed`: abandoned/failed/error server session, or explicit device
  `provider_error` evidence. Normal caller hangup is not classified as failed.
- `callback`: a server handoff flag or device `handoff_requested` event. This is
  callback review only; it is not a transfer and does not prove contact.
- `transfer`: reserved for verified live-transfer evidence. The current gateway
  has no live transfer implementation, so every result reports
  `transfer_status: "not_implemented"` and `transfer_verified: false`.
- `caller_hung_up`: the server recorded the caller hangup outcome.
- `unknown`: unavailable, conflicting, legacy or unclassifiable evidence.

`business_action_verified` is always `false` in this projection; provider
receipts and Glass Box operations remain the authoritative evidence of an
external action.

## Focused proof test

Run:

```sh
node --import ./tests/ts-register.mjs --test tests/test-call-cycle.test.mjs
```

`tests/test-call-cycle.test.mjs` applies the real migrations to an isolated
SQLite D1 fixture, seeds a dummy active cellular session with a confirmed
contact, closes it through the real `processBackgroundMessage` close path, and
intercepts provider HTTP only (`globalThis.fetch`). It asserts:

1. One dummy CRM record (`external_id: 555`) and one dummy Desk record
   (`external_id: 777`) are created through owner-approved execution.
2. Retrying approval and repeated export requests return the saved receipt and
   perform no additional provider writes (exactly one write per service).
3. The call close message is idempotent, and separate dummy calls prove
   `completed`, `failed`, `callback` and no-transfer/`unknown` classification,
   including a `provider_error` device event.
4. Tenant B cannot read Tenant A's owner action status, approve its proposal, or
   read its mobile/execution evidence.
5. Glass Box call detail and execution events expose the provider references
   (`555`, `777`) and operation states without leaking the dummy name, phone,
   email, secret transcript text, raw device `outcome`/`detail`, tool arguments,
   results, transcripts or caller audio.

Related current checks:

```sh
npm run typecheck
npm run build
node --import ./tests/ts-register.mjs --test tests/zoho-owner-execution.test.mjs tests/zoho-billing-scope.test.mjs tests/security-voice-devices.test.mjs
```

## Limits and next verification

- The proof uses dummy data and mocked Zoho endpoints; it does not prove live
  Zoho account permissions, required fields, or production schema readiness for
  a specific account.
- Live live-transfer is not implemented. `handoff_requested` remains a
  callback request that an operator reviews manually.
- Physical Android audio/telephony behavior and a production deployment are
  separate acceptance steps and are not performed by this test.
- Retired historical test scripts mentioned in older docs (for example
  `test:zoho`, `test:zoho:browser`, `test:voice-devices`, `test:call-cleanup`,
  `test:hardening`, `test:browser`, `release:gate`) are not present in the
  current `package.json`; use the commands above unless a separate task
  explicitly restores a gate.
