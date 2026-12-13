# Operations reference

Short, verified procedures for running and diagnosing Mizan Voice locally. Nothing here
deploys, migrates or changes production.

## Local checks

```bash
npm ci                  # pinned dependencies (Node.js 24)
npm run typecheck       # tsc --noEmit
npm run build           # Wrangler dry run against wrangler.toml
npm run assets:check    # public pages + embedded UI assets match source
npm run config:check    # sanitized feature states from wrangler.toml
npm run staging:check   # only with a separate wrangler.staging.toml
```

Known pre-existing failures on an unmodified `main`: `tsc` reports
`src/lib/browser-node.ts:60` and `tests/artifacts.test.mjs` fails because Node's strip-only
TypeScript cannot parse a parameter property in `providers.ts`. They are unrelated to
runtime defects and are not fixed here.

## Focused tests

```bash
node --import ./tests/ts-register.mjs --test tests/<file>.test.mjs
```

Helpers (`tests/reliability-helpers.mjs`, `tests/security-helpers.mjs`) build the real
TypeScript modules with esbuild over an in-memory `node:sqlite` D1 shim. Tests are focused
functional checks for concrete defects, not a release gate (see AGENTS.md).

## Migration status without applying changes

```bash
node scripts/db.mjs status  --local   # or --remote (read-only)
node scripts/db.mjs inspect --local   # tables/indexes only
npx wrangler d1 execute mizan-portal-db --remote --file=./scripts/backend-readiness.sql --json
```

`scripts/db.mjs` records applied files in `schema_migrations`. An existing production
database has no history yet, so do not run `apply-all --remote` against it.

## Identifying unavailable external services

- `npm run config:check` and `GET /api/admin/runtime-config` (super admin) report
  `available`, `configuration_required`, `disabled`, `unavailable` or `failed` per feature,
  with secret names only as booleans.
- Optional services degrade by design: `VOICE_METRICS` (Analytics Engine entitlement),
  `AUDIO_BUCKET` (R2 archive), company executors (`COMPANY_THINK`/`COMPANY_PI`/`COMPANY_CODE`).
  The dashboard capability page shows per-integration status from real rows.

## Evidence labels

Use these labels in reports and never promote one to another:

- **local** – executed on this machine against SQLite/in-memory or a local server.
- **mock** – provider responses were simulated; no provider was contacted.
- **provider-tested** – an authorized provider account was contacted in a controlled test.
- **live/externally verified** – observed in the real deployment with real customer traffic.

Static source inspection is none of these; call it "source inspection".

## Common setup failures

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Install the pinned dependencies…` | `node_modules` missing | `npm ci` |
| `workers_dev`/TOML parse error | key placed below a table header | keep bare keys above `[[routes]]` |
| Upload error 10089 | Analytics Engine binding without entitlement | leave `VOICE_METRICS` commented |
| `no such table` in a focused test | test seeded fewer migrations than the code needs | load the schema in the helper |
| Company roles `blocked / executor_unconfigured` | `COMPANY_OPERATIONS=enabled` without executor bindings | bind the executors or disable the fleet |
| Login loop / 401 on `/api/client/*` | missing or expired session, or tenant suspended | sign in again; check tenant status |
| `CONTACT_ENC_KEY` errors | key missing or changed | restore the original 32-byte base64 key |

## Requires explicit owner authorization

Production deploy, remote/production migrations, secret changes, enabling paused builds or
deployments, paid services or credits, real outbound messages to customers, real charges or
refunds, and any change to production data or configuration.
