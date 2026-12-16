# Glass Box: Mobile Gateway evidence (2026-12-09)

## Original privacy boundary
Commit 6911a332b0ad947cbfbe1fd12165e1723202e159 introduced cellular admission detection, suppressed transcript WS messages and record_turn queue messages, disabled contact controls and learning on cellular calls. The phone path has no private contact form. It uses a device identity, not caller identity; supplying a phone number is not identity verification. Preserve these restrictions. No legal basis/notice record or tenant transcript policy is established in the inspected paths. This PR deliberately does not add an enable switch, record cellular transcripts or learning, collect caller audio, regenerate TTS, or activate optional original outgoing TTS archiving.

## Existing authoritative sources and limits
- call_sessions: server session start/end, lifecycle status (completed does not imply a completed business action; abandoned end may be estimated), optional outcome columns. Agent end_reason uses a fixed cellular outcome, handed_off means a request/pause rather than a transfer.
- voice_admissions: authenticated device link via device: key; closed admissions expire after roughly 24 hours. No raw IP key returned.
- voice_device_events and voice_devices (migration-015): HMAC-authenticated, admission-bound event ingress; dedupe device/event identity; events retained 90 days; current device heartbeat/status; no caller audio. Device events describe reports, not proof of handset playback or business completion. Callback review marker records review only. Unlinked missed calls and device-wide events remain in the existing Mobile Gateway dashboard, not invented call_sessions.
- Existing Glass Box action receipts remain authoritative; no duplicate action rows from device events. Linked client callback requests get a distinct category, not a claim of contact. No live transfer capability in current gateway.
- Legacy calls without surviving admission or linked events remain channel unknown. Existing redacted browser history is preserved; known cellular/conflicting channels withhold transcript display. No new persistence or migrations.
- Call duration is server-session duration, not PSTN billed duration. No historical heartbeat snapshots or physical answer/playback evidence inferred.
- Future gated transcripts require a documented notice and lawful processing basis, tenant policy, trusted per-call evidence, redaction and deletion/retention design, with revocation; never infer permission from device enrollment, contact consent or caller number.

## Outcome classification (2026-12-16)

Mobile call evidence also returns `outcome_classification`, kept separate from
business/provider evidence:

- `completed`: server session only (`end_reason='completed'`), never proof of a
  CRM/Desk/business action.
- `failed`: abandoned/failed/error server outcome or explicit device
  `provider_error` event; a normal caller hangup stays `caller_hung_up`.
- `callback`: server handoff flag or device `handoff_requested`; callback review
  only, not transfer and not proof of contact.
- `transfer`: reserved for verified live-transfer evidence; live transfer is not
  implemented, so `transfer_status` stays `not_implemented` and
  `transfer_verified` / `business_action_verified` stay `false`.
- `unknown`: unavailable, conflicting, legacy or unclassifiable sources.

The Glass Box call panel renders this classification with an explicit note that
live human transfer is not implemented and the label does not prove a business
action. Proof: `node --import ./tests/ts-register.mjs --test tests/test-call-cycle.test.mjs`.
See [Dummy test-call cycle](CALL_CYCLE.md).

## Boundaries
This PR changes only Glass Box read projection/UI and docs. No live voice transport, provider, receipt producer, billing, device registry, workflow, schema or deployment change. No canonical ID mapping added. Authentication and tenant authorization remain in existing Glass Box API. Missing optional source is unavailable, not zero. Device event free-form detail/outcome, credentials and reasoning are not selected. Optional outgoing TTS archive remains as-is and disabled by default.
