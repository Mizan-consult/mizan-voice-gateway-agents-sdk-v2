# Copilot instructions for Mizan Voice Gateway

`AGENTS.md` holds the current owner direction and always wins over this file.
Read it before proposing changes. Historical docs under `docs/` are references,
not active requirements.

## What this codebase is

A production multi-tenant voice-agent gateway for Egyptian Arabic phone-style
conversations, running on Cloudflare Workers and Durable Objects. One Durable
Object instance per call (`"<slug>:<sessionId>"`). Tenant isolation comes from a
signed session, never from a URL parameter. This is a production application for
one business (Mizan Consult) that onboards other tenants through its own admin
API - not a reusable SDK.

## Project structure

- `src/index.ts` - Worker entry: routing for voice WebSocket, client/admin APIs,
  webhooks, background queue consumer, scheduled tasks, static assets.
- `src/agent.ts` - `MizanVoiceAgent` Durable Object: STT, conversation manager,
  LLM, TTS orchestration per call.
- `src/lib/` - domain modules: auth, tenant, conversation-manager, CRM, billing,
  integrations (Zoho, telephony, mail), artifacts, glassbox, workspace, etc.
- `src/mcp/` - MCP tool surface.
- `tests/*.test.mjs` - Node test runner suite (`npm test`).
- `scripts/` - build/config/db/sync helpers.
- `migration-*.sql` + `schema.sql` - additive D1 migrations.
- `wrangler.toml` - production Worker configuration and bindings.
- `docs/` - operational and historical documentation.

## Commands

- Install: `npm ci`
- Typecheck: `npm run typecheck` (must pass)
- Build validation: `npm run build` (Wrangler deploy dry-run)
- Tests: `npm test`
- Runtime config check: `npm run config:check`
- UI asset sync check: `npm run assets:check`
- Local DB: `npm run db:migrate`, `npm run db:status`, `npm run db:inspect`

## Contribution requirements

- Keep `npm run typecheck` and `npm run build` green. Run `npm test` when you
  touch behavior it covers.
- Never commit secrets or real credentials. `.dev.vars` is local-only; document
  new variables in `.dev.vars.example` with empty placeholders.
- Migrations are additive and numbered (`migration-NNN.sql`). Never run
  migrations against production.
- Never push to `main`: `.github/workflows/deploy.yml` deploys production on
  push to `main` (documentation-only changes are excluded).
- Preserve tenant isolation, authorization, privacy, idempotency, verified
  execution receipts and observability. Report only what was actually tested.

## Key technical principles

- The agent speaks Egyptian colloquial Arabic by default, English on request;
  dialect guards exist in code, not only in prompts.
- HTTP integrations must use HTTPS and an exact host allowlist.
- Failures must be explicit: no silent success, no inferred delivery without a
  receipt.
- Prefer simple solutions over new infrastructure or cost.
