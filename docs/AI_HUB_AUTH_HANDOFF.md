# AI Hub authentication - integration handoff

Status: Voice side implemented and tested against the Hub contract that exists
in `mizan-ai-hub/src/identity/` (2026-12-13). Not enabled in production: no
`MIZAN_HUB_*` values are configured yet. There is one central identity: AI Hub.
Voice does not talk to Google and does not create a second user identity.

## The Hub contract Voice relies on (as implemented in AI Hub)

1. **Start** - `GET {HUB}/auth/google/start?client_id&redirect_uri&code_challenge&state`
   - `client_id` must be registered in the Hub (`registerClient`), with the
     Voice redirect URI in its allowlist.
   - `code_challenge` is PKCE S256; `state` is echoed back unchanged.
2. **Callback** - after Google sign-in the Hub redirects to the registered
   `redirect_uri` with `?code=<single-use>&state=<echo>` (or
   `?error=no_tenant_membership` when the account has no active tenant).
   The code expires in 60 seconds.
3. **Redeem** - `POST {HUB}/v1/auth/token` with JSON:
   `{client_id, client_secret, code, code_verifier, redirect_uri}`
   - Response (`identityContext`):
     `{token_type:"Bearer", account:{id,email,name}, tenant:{id,name,role},
       memberships:[{tenant_id,name,role}], product:{id,access}, revision, authorized}`
   - `product.access` is `active`, `trial` or `none`; `authorized` is true only
     for `active`/`trial`. Voice requires `product.id === "voice"`.
4. **Membership and roles** come from `mizan_memberships` (owner,
   billing_admin, operator, reviewer, observer). Voice maps owner and
   billing_admin to `clinic_admin`, everything else to `employee` (least
   privilege). `super_admin` stays a Voice-local role and is never granted by
   the Hub.
5. **Revocation** - the Hub rotates an account revision; Voice stores it in its
   session and can compare it with `account_session_revisions`.

## What Voice implemented

- `src/lib/central-auth.ts`:
  - `GET /auth/central/start` - redirects to the Hub with PKCE S256 and a
    signed, HttpOnly, `SameSite=Lax`, 10-minute state cookie (verifier, state,
    post-login path).
  - `GET /auth/central/callback` - verifies state, redeems the code
    server-to-server, checks Voice entitlement and tenant status, resolves the
    tenant and user server-side, then issues the ordinary Voice session cookie
    (`__Host-mizan_session`, HttpOnly, Secure, SameSite=Strict, 7 days, fresh
    `jti` every login). State cookie is cleared in the same response.
- Tenant mapping: `hub_tenant_links(hub_tenant_id -> tenant_slug)` or the
  `MIZAN_HUB_TENANT_MAP` JSON variable. Never inferred from email, slug or URL.
- Account mapping: `hub_account_links(hub_account_id -> user_id)`. The first
  Hub account of a tenant with no users bootstraps it as admin; any other
  unlinked account is refused (`account_link_required`) - existing accounts
  are never merged by matching email.
- Migration `migration-031.sql` (applied to production 2026-12-13).
- Tests: `tests/central-auth.test.mjs` (16 cases: redirect/PKCE, exchange,
  expired and replayed codes, entitlement, tenant link, suspension, bootstrap,
  cross-tenant refusal, role mapping, no secret/code echo).

## Configuration

Worker secrets (`wrangler secret put`):
- `MIZAN_HUB_CLIENT_SECRET`

Worker variables:
- `MIZAN_HUB_ORIGIN` (e.g. `https://hub.mizanconsult.com`)
- `MIZAN_HUB_CLIENT_ID`
- `CENTRAL_AUTH_ENABLED=true` (off by default; existing login keeps working)
- `MIZAN_HUB_TENANT_MAP` (optional JSON, only when no link rows exist)

## What AI Hub needs to do

1. Register the Voice client (`registerClient`) with product `voice` and the
   exact redirect URI(s): `https://mizanconsult.com/auth/central/callback`,
   `https://www.mizanconsult.com/auth/central/callback` (and the codespace or
   preview URI if needed).
2. Ensure `mizan_product_access` has a `voice` row (`active` or `trial`) for
   each tenant that should reach Voice.
3. Give Voice the Hub `tenant_id` values so they can be linked to Voice
   tenants: preferably insert rows into `hub_tenant_links(hub_tenant_id,
   tenant_slug)`, or set the `MIZAN_HUB_TENANT_MAP` JSON variable
   (`{"<hub-tenant-id>":"<voice-slug>"}`) as a stopgap. Linking is a human
   decision per tenant: nothing is ever matched automatically.
4. Confirm the Hub's `client_secret` handling for the Voice client.
5. Decide whether `/login` on Voice should redirect to the central flow once
   enabled (today the local login remains and central is additive).

## Security notes

- The client secret, the code and the verifier never reach the browser; the
  browser only carries the single-use Hub code.
- Nothing logs the code, the secret or the Hub error body; failures return
  uniform messages.
- The Voice session stays a Voice-signed cookie; a shared parent-domain cookie
  is not the security boundary.
- Bounded freshness: membership is re-checked at each login; a session lives at
  most 7 days, and Hub revision rotation can invalidate it.
