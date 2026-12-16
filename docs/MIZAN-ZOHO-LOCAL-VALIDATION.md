# CRM and Desk handoff against main

Baseline `3e491b223baaa74a6feb42801f06f08065ae6e4f`. Cloudflare Workers Builds lists a `main` trigger running `npx wrangler deploy`. The GitHub workflow also has a production deploy job guarded by `refs/heads/main` and a successful validation job. Keep this change local until the owner resolves the production release decision.

## Local verification

Current focused verification uses `npm run typecheck`, `npm run build` and
`node --import ./tests/ts-register.mjs --test tests/test-call-cycle.test.mjs`
(plus `tests/zoho-owner-execution.test.mjs` and `tests/zoho-billing-scope.test.mjs`).
See [Dummy test-call cycle](CALL_CYCLE.md).

Historical note: the earlier `node tests/zoho-crm-desk-handoff.test.mjs` script is
retired, as are `npm run test:zoho`, `test:zoho:browser` and
`node tests/zoho-hq-oauth.test.mjs`; those files are not present in the current
repository. Their recorded results below describe the earlier 2026-11-21
revision and are retained only as historical context, not active release gates.

## Account details still to verify before live use

CRM needs the exact API name of a dedicated unique external ID field on Leads. Desk needs the organization and department IDs for the intended test queue. The test uses `Mizan_Reference` and fabricated Desk identifiers. They establish the expected request shape. Existing read access and OAuth refresh alone cannot establish write privileges or validate account-specific required fields. An ambiguous provider response stays pending for reconciliation through the existing export ledger.

The local test requires no real Zoho secrets or transfer key. The production schema, live write readiness and account-specific IDs were not verified by this fixture.

## HQ CRM OAuth button

Adapted the authorization flow from `feat/zoho-crm-multidc-release` (`b4a04102`) for the current main checkout. The new button is scoped to `mizan-hq`, US Accounts, CRM Leads and the existing `Mizan_Reference` field. Desk stays on its current manual configuration screen. The button uses the existing contact-sharing consent and leaves automatic export off. A current HQ clinic admin or super admin must approve the Zoho authorization.

Register this exact redirect in the **Mizan Voice CRM** server-based application, and configure the same public value in the Worker as `ZOHO_CRM_OAUTH_REDIRECT_URI` when release is authorized:

```text
https://www.mizanconsult.com/api/client/integrations/zoho/crm/oauth/callback
```

The HQ route uses the existing `ZOHO_CRM_OAUTH_CLIENT_ID` and `ZOHO_CRM_OAUTH_CLIENT_SECRET` bindings with the fixed US endpoints. It does not interpret the multiregion binding. The live binding inventory supplied by the owner did not include the redirect variable. Before enabling the button, confirm the callback registration, binding values through the existing secret controls, and the CRM app grant for Leads create, update and read. Apply additive `migration-016.sql` through the approved release process. The migration is for one-time state only, and the connection still uses `zoho_integrations`. The test establishes local readiness, while live approval, write access and the associated account settings remain unverified.

The callback strips query parameters, uses a same-origin POST to recover the existing Strict session cookie and returns to the integrations panel. D1 consumes the hashed state atomically and ties it to the tenant, actor, exact session and a ten-minute expiry. Cancellation consumes a valid state without exchanging a token. A missing refresh token fails closed. A connection enabled after the flow started cannot be overwritten by this flow.

The earlier HQ OAuth browser check (`node tests/zoho-hq-oauth.test.mjs`, optionally with `MIZAN_TEST_CHROMIUM=/usr/bin/chromium`) is also retired from the current test inventory; provider traffic in that historical check was intercepted.

Historical result (2026-11-21, retired scripts): local exit code 0 was recorded for `npm run typecheck`, `npm run assets:check`, `npm run test:zoho`, `node tests/zoho-crm-desk-handoff.test.mjs` and `MIZAN_TEST_CHROMIUM=/usr/bin/chromium node tests/zoho-hq-oauth.test.mjs`. Chromium linked after a synthetic external consent page, carried the Strict cookie only on the completion POST, and returned to the HQ integrations panel. The source inventory check reported the pre-existing regex-based `/api/client/voice-devices` marker mismatch on main. The route and its regex were preserved. These historical results are not current deployment validation.


### Production schema compatibility

The live database has a legacy `zoho_oauth_states` table. Migration 016 creates
`zoho_oauth_states_v2` and its expiry index. It leaves the legacy schema and
rows intact. The Worker and the release schema check use the new table. The
mock release tests run the complete flow against fresh and legacy fixtures,
including replay and verification that the legacy row and columns survive.

For the release commit marked `[deploy via workers builds]`, the production job
in GitHub Actions skips deployment, and the existing Workers Builds main trigger
publishes. The public redirect is declared in Wrangler configuration so it is
included with that Worker version. Record the current Worker version and D1
Time Travel bookmark before migrating. Worker rollback restores the prior
version without reversing the additive migration. A D1 restore would affect
subsequent database writes and is a separate incident recovery decision.
