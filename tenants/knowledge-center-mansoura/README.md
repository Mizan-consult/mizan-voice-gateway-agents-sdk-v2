# Knowledge Center Mansoura

Mizan tenant profile for Knowledge Center Mansoura (سنتر نولدج), المنصورة.

`profile.json` is the source of truth:

- Only entries with `status: "verified"` are imported into `tenant_knowledge`.
- `pending_owner_confirmation` lists missing facts the center owner must confirm.
  They are never imported, so the assistant cannot state them as facts.
- Every verified entry carries its sources.

Provision into an isolated database:

```sh
node scripts/provision-tenant.mjs tenants/knowledge-center-mansoura/profile.json \
  --sqlite /tmp/kc-mansoura.sqlite --init-schema
```

Reruns are idempotent and preserve owner edits. See
`docs/KNOWLEDGE-CENTER-MANSOURA.md` for research, verified facts, acceptance
results and the outstanding information needed from the owner.
