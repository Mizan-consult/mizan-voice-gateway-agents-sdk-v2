# XPay payments (manual monthly renewal)

XPay is a second payment rail for self-serve tenants, alongside Paymob.
XPay does **not** currently offer recurring charges or saved cards, so this
integration is renewal-by-invoice: each month the tenant receives a payment
link and pays through XPay hosted checkout. Access is extended only after a
signature-verified webhook.

Official reference: <https://docs.xpay.app/en>

## Flow

1. A tenant admin opens the billing page and presses renew
   (`POST /api/client/subscription/xpay/checkout`).
2. The worker validates the plan from the server-side catalog, creates a local
   invoice, calls `POST /checkout/sessions` with an `Idempotency-Key`, and
   returns the hosted checkout URL. The amount is never taken from the client.
3. The customer pays on `checkout.xpay.app`.
4. XPay posts a signed webhook to `/webhooks/xpay`. The handler verifies
   `XPay-Signature` (HMAC-SHA256 over `t.rawBody`, 5-minute replay window),
   deduplicates on `event.id`, re-checks the amount and currency, then marks
   the invoice paid and extends the tenant subscription by one period.
5. The scheduled job (every 5 minutes) prepares a renewal invoice and emails
   the link starting 7 days before expiry.

A redirect back to `/client` never grants access; only the webhook does.

## Environment

Secrets are set with `wrangler secret put` and never committed:

| Variable | Purpose |
| --- | --- |
| `XPAY_SECRET_KEY` | `sk_test_*` for sandbox, `sk_live_*` for live. Server-side only. |
| `XPAY_WEBHOOK_SECRET` | `whsec_*` signing secret of the webhook endpoint. |
| `XPAY_BASE_URL` | Optional. Defaults to `https://api.xpay.app`. |

The plan price is the existing catalog: `MIZAN_PLAN_AMOUNT_PIASTERS`,
`MIZAN_PLAN_VOICE_MINUTES`, `MIZAN_PLAN_MESSAGES`,
`MIZAN_PLAN_CONCURRENT_CALLS`. `CONTACT_ENC_KEY` encrypts the checkout URL at
rest, and `MIZAN_ACCOUNT_ORIGIN` is the account origin used in links.

## Setup

1. Apply `migration-030.sql` to D1 before deploying (creates `xpay_invoices`
   and `xpay_events`). Do not run it against production without approval.
2. In the XPay dashboard, enable test mode and create a webhook endpoint for
   `https://<origin>/webhooks/xpay`, subscribing to
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`
   and `checkout.session.expired`; copy its `whsec_*`.
3. Set the secrets above for the target environment.
4. Pay in sandbox with XPay's test card (`5123 4500 0000 0008`, expiry `01/39`).

Live and test keys are separate; the API URL does not change.

## Behaviour

- Manual renewal only: no automatic recurring charges, no saved cards.
- The paid period is 30 days. Renewing early extends from the current
  `paid_until`; paying within the 3-day grace period still extends from the
  original expiry date, not the payment date.
- A tenant whose current subscription is an active auto-renewing Paymob
  subscription must stop renewal before paying through XPay (HTTP 409).
- XPay payments never overwrite an active Paymob subscription; a cancelled,
  expired one can be replaced, matching the existing renewal rules.
- The webhook is idempotent: duplicate deliveries and replayed event IDs do not
  extend access twice.
- Failed, unpaid or amount-mismatched events grant nothing.

## Verification

`tests/xpay.test.mjs` runs the real schema and modules against in-memory
SQLite with a fake XPay API:

```
node --experimental-transform-types --import ./tests/ts-register.mjs --test tests/xpay.test.mjs
```

Covers signature tampering/replay, one-time activation, one-period early
renewal, failed/mismatched payments, server-side plan amount, pending invoice
reuse, renewal reminders and session expiry.

Status: **implemented and locally tested**. No live XPay payment or production
migration was performed.
