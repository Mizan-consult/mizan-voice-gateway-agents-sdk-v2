# CRM and Desk handoff against main

Baseline `3e491b223baaa74a6feb42801f06f08065ae6e4f`. Cloudflare Workers Builds lists a `main` trigger running `npx wrangler deploy`. The GitHub workflow also has a production deploy job guarded by `refs/heads/main` and a successful validation job. Keep this change local until the owner resolves the production release decision.

## Local verification

Run `npm run typecheck` and `node tests/zoho-crm-desk-handoff.test.mjs`. The latter calls the actual Worker router, applies migrations 001–008 to an isolated SQLite fixture, reapplies 008 and intercepts every Zoho request. It exercises signed tenant setup, encrypted credential persistence, US OAuth refresh, a single Lead upsert and a single Desk ticket creation with durable receipts and a repeat of each export.

## Account details still to verify before live use

CRM needs the exact API name of a dedicated unique external ID field on Leads. Desk needs the organization and department IDs for the intended test queue. The test uses `Mizan_Reference` and fabricated Desk identifiers. They establish the expected request shape. Existing read access and OAuth refresh alone cannot establish write privileges or validate account-specific required fields. An ambiguous provider response stays pending for reconciliation through the existing export ledger.

The local test requires no real Zoho secrets or transfer key. The production schema, live write readiness and account-specific IDs were not verified by this fixture.
