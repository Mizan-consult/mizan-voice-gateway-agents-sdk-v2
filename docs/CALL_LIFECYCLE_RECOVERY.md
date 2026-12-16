# Call release and recovery

Review date: 2026-11-22. Baseline: `main@7efb0bf`.
This review does not identify the root cause of the owner's historical incident:
the deployed version, old cleanup job and production logs were not inspected.
It repairs observable failure modes in the current source without deployment.

## Findings

`wrangler.toml` configures `*/5 * * * *` (every five minutes), not five hours.
Voice admission expires after 60 seconds if unused; a claimed call has a hard
maximum of 25 minutes, or a shorter configured per-call limit. Admission capacity
already excludes expired rows, even before their physical deletion.

However, the direct WebSocket close previously released the admission and settled
usage without closing `call_sessions` immediately. The session status depended on
queue delivery, and the close handler marked itself closed before those writes.
A failure in direct D1 closure could stop it before enqueueing recovery. The
browser also had no signed release request on page/iframe removal or a late
ticket response after a cancelled connection attempt.

## Changes

1. Close admission, session and usage in one transactional D1 batch. Queue failure
   no longer leaves session status active after a successful direct close.
2. If direct D1 closure fails, still attempt durable queue recovery. Redelivery of
   an end-session message also repairs admission/usage even if its dedupe marker
   was already stored.
3. The admission response includes a separate-purpose `endToken`, bound to tenant,
   session and origin. It can close that call after its 60-second opening token
   expires; it cannot open/replay a WebSocket connection or close another call.
4. The browser sends `/api/voice/end` on end/error/pagehide with sendBeacon and a
   keepalive-fetch fallback. An abandoned late ticket is also released. This is
   independent of microphone mute, private contact entry and audio playback.
5. The existing five-minute cron transaction repairs expired admissions, stale
   active session status and unsettled usage before generating reports. It retains
   live unexpired leases. It purges only closed admission rows older than a day.

The Agent's existing operations poll sees a remotely closed admission and stops
the session. The existing hard deadline still bounds calls when the browser close
notification and queue are both lost. No heartbeat timer, new migration, paid
provider, extra Worker or change to the cron schedule is required by this patch.

Browser notification is best effort: a network outage or killed process may
prevent it from arriving. Hard expiry and the scheduled recovery remain necessary;
this patch does not promise immediate notification through a disconnected network.

## Zoho interaction

Browser admission and a Zoho pending export are different records. Only live,
unexpired admissions consume concurrent-call capacity. Zoho pending operations
do not keep a call open.

Recovery **updates call status, never deletes call history**. It does not touch
`zoho_exports`, `booking_operations`, contact forms or external records. Deleting
call history as an occupancy workaround is unsafe: the optional Zoho migration
uses a session foreign key, so deleting that session could remove its local export
receipt and lose reconciliation evidence. A pending provider operation must not
be blindly deleted/retried, because the remote write may already have succeeded.

Six regression groups cover token scope/purpose/expiry, actual Worker close routes,
atomic rollback, queue repair, 20 expired calls, retained pending receipts/live
leases, queue outage and direct-D1 outage recovery. Browser acceptance checks both
the end button and iframe removal release their reservations.

## Zoho activation checklist (PR #38)

- Before deploying the Zoho-enabled build, apply additive migration-008 to the
  selected environment after 001–007. Do not replay historical ALTER migrations.
- Preserve `CONTACT_ENC_KEY`; never rotate it merely to enable an integration.
- In the portal's Zoho page, configure the correct region, OAuth client ID/client
  secret/refresh token and product IDs. CRM also needs its dedicated unique
  External ID field. Enter secrets only in the protected setup fields.
- Run OAuth verification, then test an actual export/ticket/booking with synthetic
  contact data. Token verification alone does not validate every product scope,
  mandatory field, staff member or plan entitlement.
- The five-minute cron is already in the repository's Worker configuration. Do
  not add a destructive job that periodically deletes call history or pending
  Zoho operations. Check the actual deployed trigger after an authorized rollout.

This PR is separate from Zoho integration #38 and clip repair #37. The historical
release gate and lifecycle workflow described above are retired. Current focused
checks are `npm run typecheck`, `npm run build`, and the targeted tests documented
in [Dummy test-call cycle](CALL_CYCLE.md), including idempotent `end_session`
close handling and provider receipt replay.
