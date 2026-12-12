# Database: authoritative schema and guarded migrations

## Authoritative sequence

A database is complete when the following files are applied in this exact order:

1. `schema.sql` (baseline tenants, sessions, users, usage, rate limits, login throttle)
2. `migration-001.sql` … `migration-029.sql` (numeric order)
3. `migration-messenger.sql`, `migration-whatsapp.sql`, `migration-messenger-personal.sql`

`migration-029.sql` makes the previously lazy tables explicit: `support_messages`,
`voice_chat_messages`, `telegram_links`, `telegram_operator_grants`,
`owner_outbound_messages`, `hq_browser_node`, `hq_browser_jobs`. The runtime
`CREATE TABLE IF NOT EXISTS` helpers remain only as a compatibility net for
databases that have not applied 029 yet; 029 is the authoritative definition.

`scripts/backend-readiness.sql` remains the read-only production inventory.

## Guarded runner

```bash
node scripts/db.mjs status   [--local|--remote]   # recorded migrations + repository list
node scripts/db.mjs inspect  [--local|--remote]   # tables/indexes only, read-only
node scripts/db.mjs apply migration-028.sql --local
node scripts/db.mjs apply-all --local
```

- `--local` is the default. `npm run db:migrate` now runs `apply-all --local`.
- Remote writes require **both** `--production` and
  `MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1`, and print the database name/id first.
- `status`/`inspect` are read-only and may target remote without the write guard.
- Applied files are recorded in `schema_migrations`, so `apply-all` skips what is
  already recorded. An existing production database has no history yet: record
  nothing automatically; inspect it first and apply only individually authorized
  files.
- Nothing in tests or builds invokes the runner.

## Production prerequisites (not applied by this PR)

- Confirm the exact object inventory with `scripts/backend-readiness.sql`.
- `migration-026.sql` rebuilds `company_tasks` (drops the single-child
  `parent_id UNIQUE`); back up D1 first. It is not repeatable by design.
- `migration-025.sql` contains `ALTER TABLE ... ADD COLUMN` statements that fail
  on a partial re-run; apply once, then record it.
- `migration-029.sql` is additive and repeatable.

## Known non-repeatable files

`schema.sql` and the `IF NOT EXISTS` migrations are repeatable. Files containing
`ALTER TABLE ... ADD COLUMN` (001, 002, 010, 025) or a table rebuild (026) are not;
the tracking table is what makes the sequence safe.
