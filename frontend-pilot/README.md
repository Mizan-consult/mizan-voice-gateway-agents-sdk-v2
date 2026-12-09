# Mizan React UI pilot — isolated design slice

This is a portable React/Vite pilot in the existing Mizan repository, NOT an initialized Catalyst project, a production frontend replacement, or a deployment. The owner requested a professional React frontend and exploration of Slate. No production routes, workers, D1, credentials, OAuth, legacy UI, or billing changed. The existing engineering contract still applies to migration of real functionality.

Run with Node 22.12+:
```sh
cd frontend-pilot
npm install
npm run build
npm run dev
```
Commit the generated lockfile after verifying the dependency tree. Do not deploy this draft directly.

Default preview uses explicit synthetic examples, no API calls and no mutations. The source has a read-only adapter enabled only by ?live=1 on the exact existing Mizan HTTPS origins. Serving it there requires a separately reviewed route/static asset integration, auth and CSP tests. On Slate, default preview remains synthetic. Do not relax CORS or copy session tokens to connect Slate; establish same-origin routing or a documented secure auth architecture first. The legacy portal remains the functional fallback; not all controls have been migrated. The links to the existing portal are intentionally navigation, not fake new controls.

## Coverage and migration gates
- Overview: auth/me, assistant-status, sessions, knowledge_count, daily_calls.
- Calls: list/search; details/export remain in legacy.
- Clients: contacts and requests read-only; statuses/exports remain legacy.
- Knowledge: list/search; editing remains legacy.
- Reports: real available metrics; missing values shown as unavailable.
- Links: call link display/copy; QR and embed remain legacy.
- Billing, Zoho, settings, devices: explicit legacy navigation pending migration.
- Public website, admin, login, support, voice client unchanged.

Before promoting: inventory baseline; all old-to-new mappings; lockfile and dependency review; build and browser tests at mobile/desktop; keyboard and RTL; error/empty and auth denial; two synthetic tenants; no cross-tenant data; asset sync if integrated; full release gate. Do not merge/deploy automatically. Verify actual request and voice outcomes with the current providers separately.

Catalyst next: select existing project, enable Slate and run interactive catalyst init (React/Vite). Verify CLI-generated .catalystrc and catalyst.json before configuring the deployment. No Catalyst identifiers generated manually. Build output dist. Do not create paid resources or change DNS until budget, auth and release gates are verified.
