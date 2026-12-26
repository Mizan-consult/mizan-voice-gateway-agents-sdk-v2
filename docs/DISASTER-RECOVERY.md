# Recovery and disaster readiness

Review date: 2026-12-19. This runbook records what the repository actually
implements and what still needs an authorized human decision. Nothing here was
exercised against production. Do not run a destructive drill against
production; read-only checks and a staging environment are the intended path.

## 1. What the deployment consists of

From `wrangler.toml` (verify against the deployed configuration before an
incident, since the dashboard can drift):

| Component | Binding | Recovery-relevant property |
| --- | --- | --- |
| Worker `mizan-voice-gateway` | two Custom Domains | versioned deployments, roll back to a previous version |
| D1 `mizan-portal-db` | `DB` | point-in-time backups through D1 Time Travel |
| KV `...-TENANT_CONFIG` | `TENANT_CONFIG` | a cache in front of D1, not a source of truth |
| Durable Object `MizanVoiceAgent` | `MIZAN_VOICE_AGENT` | SQLite-backed per-call state |
| Queue `mizan-background` | `BACKGROUND_QUEUE` | 3 retries, no dead-letter queue |
| R2 `AUDIO_BUCKET` (optional) | `AUDIO_BUCKET` | not bound in this `wrangler.toml`; TTS archive only |
| Cron | `*/5 * * * *`, weekly | retention, call repair, outbox recovery |

Code and static assets live in the repository and are redeployed with the
Worker; there is no separate asset backup.

## 2. Service restoration

1. Confirm the incident and the current version with Wrangler's deployment
   commands (the pinned Wrangler is 4.160.0; check its local help before
   trusting an exact subcommand).
2. Roll back to the last known-good Worker version if the fault started with a
   deployment. A rollback does not revert D1 migrations: additive migrations
   are kept in place by design.
3. If the fault is configuration or a secret, re-set it with `wrangler secret
   put` / the dashboard, then redeploy or roll forward.
4. After restoration, verify the public entry points: `/`, `/c/<slug>` (call
   page renders), an authenticated `/api/client/auth/me`, and one synthetic
   call to a test tenant. A 200 on `/` alone is not evidence that voice works.
5. Record the version, time, cause and evidence in the incident log.

Rollback of a Worker does **not** undo data written by the faulty version.
Check `voice_background_outbox`, `integration_actions`, `booking_operations`,
`zoho_exports` and customer message states before declaring recovery.

## 3. Queue recovery

The queue is the fast path, not the source of truth
([`BACKGROUND-RELIABILITY.md`](BACKGROUND-RELIABILITY.md)):

- Voice jobs are staged in `voice_background_outbox` (encrypted payload) before
  enqueue. If enqueue fails, the five-minute cron replays due rows with the same
  deterministic event id.
- The consumer acknowledges only after the handler and the scoped outbox
  deletion succeed, so a failed delivery stays retryable.
- Cloudflare retries up to 3 times and then drops the message: there is no DLQ.
  Four days of queue retention do not replace the outbox.
- The cron claims at most 25 due jobs by compare-and-set, retries with
  5-minute to 1-hour delay, and after 12 dispatches leaves the row for operator
  review. It does not silently discard it.
- Do not replay an ambiguous external send. `recoverExternalActions` marks
  interrupted `integration_actions` claims as `uncertain`; a human resolves
  them with evidence. The same rule holds for `booking_operations` and pending
  `zoho_exports`.

Operator checks (read-only): `scripts/background-health.sql` reports aggregate
pending/review counts. Logs to inspect: `voice_outbox_stage_failed`,
`voice_queue_send_failed`, `voice_outbox_recovery_failed`,
`voice_outbox_review_if_unresolved`, `external_action_recovery_failed`.

## 4. Data backup and restoration

- **D1**: Time Travel keeps point-in-time backups (the deletion receipts record
  30 days as the maximum; the actual window depends on the plan). Inspect with
  `wrangler d1 time-travel info`, restore only with explicit owner
  authorization. A restore rolls the database back and discards later writes:
  export anything still needed first, and never do it as a "test".
- **R2**: the optional TTS archive is regenerable and expires in 7 days; it is
  not a source of truth. If R2 versioning is enabled in the deployment, it is
  configured outside this repository.
- **KV**: treat as a cache. Losing it slows the next requests but loses no
  tenant data, which lives in D1.
- **Durable Object**: per-call state. A lost instance affects that call only;
  the admission and usage ledgers in D1 are settled by close or the cron.
- **Secrets**: not backed up in the repository. Keep them in the owner's
  password manager or escrow (see below).
- There is **no restore-from-backup procedure implemented or tested in this
  repository**. That is an open gap, not a claim of readiness.

## 5. Keys: recovery and rotation

| Secret | If lost | Rotation |
| --- | --- | --- |
| `SESSION_SECRET` | all sessions and outstanding call tickets become invalid; users sign in again | safe to rotate; expect sign-outs and short-lived ticket failures |
| `CONTACT_ENC_KEY` | encrypted contact fields and staged outbox payloads are unrecoverable | **do not rotate blindly**: re-encrypt existing data with both keys first. `docs/CALL_LIFECYCLE_RECOVERY.md` already says never rotate it merely to change configuration |
| `ADMIN_PASSKEY_HASH` | admin gate cannot be passed | set a new passkey hash |
| `DEEPGRAM_API_KEY`, `GOOGLE_TTS_API_KEY`, `GRADIUM_API_KEY`, `ELEVENLABS_TTS_KEY`, `OPENROUTER_API_KEY` | that provider stops working; the call reports the outage or uses its fallback | rotate at the provider, then `wrangler secret put` |
| `MIZAN_HUB_CLIENT_SECRET` | central sign-in fails | rotate together with AI Hub |
| `ZOHO_*`, `META_*`, `TELEGRAM_*`, payment keys | that integration stops; pending operations stay `uncertain` | rotate at the provider and update the Worker |

Store an escrow copy of `CONTACT_ENC_KEY` and `SESSION_SECRET` somewhere the
owner controls. Never put them in the repository, a doc or a log.

## 6. Safe replay and reconciliation

- Every external write carries an idempotency key. Replay is only allowed when
  the recorded state proves no provider write happened.
- States are explicit: `pending`, `confirmed`, `failed`, `uncertain`,
  `cancelled`, `refunded` for integrations; `pending`, `confirmed`,
  `uncertain`, `failed`, `cancelled` for bookings. `uncertain` always needs a
  human with provider evidence.
- The append-only `external_action_attempts` log records what was requested,
  what came back and who resolved it, without payloads or credentials.
- A duplicate webhook or queue delivery is absorbed by `background_events` and
  work-id claims; it must not create a second charge, message or booking.

## 7. Dependency failure behaviour

| Dependency fails | What happens |
| --- | --- |
| D1 | API returns 500; the agent cannot persist or admit; queue work retries; the cron repairs later. No in-memory state is trusted across requests. |
| KV | tenant resolution fails (it is read before D1); requests error rather than silently using another tenant |
| Queue | call work continues via `waitUntil` where possible; staged outbox rows are replayed by the cron |
| Durable Object | the call cannot start; the reservation is released on the failure path |
| Deepgram | bounded reconnects; after three failures the caller is told STT is unavailable and can finish by text or end the call |
| LLM provider | primary then fallback model; if both fail the caller sees an error, never a fabricated answer |
| TTS provider | configured fallback provider; if all fail, `audio_unavailable` with the reply shown as text and a short local cue where available |
| Meta / Telegram | webhook processing retries or marks the message for review; no blind resend |
| Zoho / calendar | the operation becomes `uncertain` on an ambiguous outcome; a human reconciles it |
| Payment provider | webhook idempotency keeps a single settlement; uncertain renewals are not charged twice |
| Network at the caller | the call page says the call was interrupted, offers a new call, and never labels it completed |

## 8. Read-only readiness checks

Safe to run against a target database:

```sh
node scripts/verify-build.mjs                        # Wrangler dry-run bundle
npx tsc --noEmit                                     # types
node scripts/db.mjs status [--local|--remote]         # migration inventory
node scripts/db.mjs inspect [--local|--remote]        # schema, read-only
wrangler d1 execute mizan-portal-db --remote \
  --file=./scripts/backend-readiness.sql              # schema readiness
wrangler d1 execute mizan-portal-db --remote \
  --file=./scripts/background-health.sql              # queue/action backlog
wrangler d1 time-travel info mizan-portal-db          # backup window
```

`scripts/db.mjs` refuses remote writes without `--production` and
`MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1`; do not set them during a drill.

## 9. Drill policy

Allowed without special authorization: read-only queries, local
`wrangler dev` exercises, and a staging deployment.

Requires explicit owner authorization and a written plan: D1 restore, Worker
rollback on production, queue purge/replay, secret rotation, and any provider
reconciliation write. Never practice on production data.

## 10. Known gaps

- No tested D1 restore procedure and no documented restore acceptance criteria.
- No dead-letter queue; outbox review is the safety net.
- No off-account export of D1 (a backup inside the same account is not
  protection against account loss).
- No documented key-escrow location in this repository (it must not be here).
- Provider-side outages are handled by fallbacks but not load-tested.
