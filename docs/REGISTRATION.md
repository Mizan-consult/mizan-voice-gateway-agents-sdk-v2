# Independent email registration

Free account creation by email, separate from paid signup and Paymob checkout.

## What it does

- `POST /api/public/register` with `{email, password, name?, organization?}`.
  The response is always a generic `202 {accepted:true}`: it does not reveal
  whether the email already has an account.
- The emailed link (`/register#verify=<code>`) calls
  `POST /api/public/register/verify`. Only then are the tenant and portal user
  created, with the organization name supplied at registration.
- Tokens are 64 random hex characters, stored only as an HMAC-SHA256 hash,
  valid for 30 minutes, and single-use (`consumed_at`).
- Password reset keeps using the existing flow:
  `POST /api/public/password-reset` then `/api/public/password-reset/complete`.
  A reset rotates `account_session_revisions`, invalidating existing sessions.
- Login/logout/session handling are unchanged.

## What it deliberately does not do

Creating and verifying an account creates **no** subscription, API key,
billing row, usage balance, model access, tool permission or channel
connection. A verified account can log in and see its own dashboard; paid
services still require a subscription.

The new tenant is created with `plan_tier='self_serve'` and no subscription.
`tenantEntitled()` (and the existing voice admission code) therefore rejects
paid voice calls and automatic Messenger/customer-message replies for it.
Tenants on explicitly approved plans (for example `pilot_14d`) keep the access
they have today. Existing customers, subscriptions, balances and payment
records are not modified.

## Prerequisites before deployment

1. Apply `migration-027.sql` to the production D1 database (creates
   `account_registrations`). The deploy workflow's schema check does not cover
   this table yet.
2. The account origin and mailer must already be configured, exactly as the
   existing signup/reset flows require: `MIZAN_ACCOUNT_ORIGIN`, and a working
   Zoho mail transport (`MIZAN_ACCOUNT_MAIL_TRANSPORT=zoho_api` in production
   or the `ZOHO_*` SMTP settings).
3. No new secret is required. `SESSION_SECRET` (at least 32 characters) is
   used to key the registration-token HMAC.

## Abuse protection

Registration reuses the account rate limiter (`auth_login_attempts`):
20 attempts per IP and 4 per email per 15 minutes, plus 128-bit random tokens,
single-use consumption and generic responses to avoid email enumeration.

## Verification

`tests/registration.test.mjs` runs the real SQL schema and TypeScript modules
in memory and covers: registration, verification, duplicate handling, expired,
invalid and reused tokens, rate limiting, tenant isolation, no commercial
entitlement, paid voice gating, signed sessions and password-reset session
invalidation.

```
node --experimental-transform-types --import ./tests/ts-register.mjs --test tests/registration.test.mjs
```

Status: **implemented and locally tested**. No live email delivery, real
Cloudflare deployment or production database migration was performed.
