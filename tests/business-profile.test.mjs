// Focused verification for the business-profile skill.
// Run: node --import ./tests/ts-register.mjs --test tests/business-profile.test.mjs
//
// One fixture, four properties:
//   1. a proposal writes nothing;
//   2. nothing is written before the review task is approved;
//   3. an approved task writes each fact, a brand manual revision, and every row is re-read;
//   4. a value that changed since the proposal is refused unless overwrite is explicit,
//      and tenant B can never apply tenant A's task.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { applyBusinessProfile, readBusinessProfile, runBusinessProfile } from "../src/lib/skills/business-profile.ts";

function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { const result = db.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; },
      };
    },
  };
}

function fixture() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE tenant_knowledge (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, category TEXT NOT NULL,
      faq_text TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE company_manual_versions (
      tenant_slug TEXT NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL,
      body TEXT NOT NULL, author TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (tenant_slug, name, revision));
    CREATE TABLE company_tasks (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, role TEXT NOT NULL, brief TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', result TEXT, reviewed_by TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), touched INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO tenants(slug) VALUES ('tenant-a'),('tenant-b');
  `);
  return { raw, env: { DB: d1(raw) } };
}

const at = new Date("2026-12-21T09:00:00+02:00");
const profileCount = raw => raw.prepare("SELECT COUNT(*) AS n FROM tenant_knowledge").get().n;

function openTask(raw, id, brief, state) {
  raw.prepare("INSERT INTO company_tasks(id,tenant_slug,role,brief,state) VALUES(?,?,?,?,?)")
    .run(id, "tenant-a", "business-profile", brief, state);
}

test("business profile proposes, waits for approval, applies, and keeps tenants apart", async () => {
  const { raw, env } = fixture();

  // 1. A proposal writes nothing and shows current vs proposed.
  const document = await runBusinessProfile(env, "tenant-a", JSON.stringify({ industry: "مقاولات", team_size: "6" }), at);
  assert.match(document, /ملف النشاط/);
  assert.match(document, /القطاع/);
  assert.equal(profileCount(raw), 0, "a proposal never writes the profile");

  // 2. A review task cannot be applied.
  openTask(raw, "task-1", JSON.stringify({ industry: "مقاولات", team_size: "6", brand_colors: "كحلي وذهبي" }), "review");
  const early = await applyBusinessProfile(env, "tenant-a", "task-1");
  assert.equal(early.ok, false);
  assert.equal(profileCount(raw), 0);

  // 3. Approved: writes each fact plus one brand manual revision, and re-reads.
  raw.prepare("UPDATE company_tasks SET state='approved' WHERE id='task-1'").run();
  const applied = await applyBusinessProfile(env, "tenant-a", "task-1");
  assert.equal(applied.ok, true, applied.detail);
  assert.deepEqual(applied.applied.sort(), ["brand_colors", "industry", "team_size"]);
  const profile = await readBusinessProfile(env, "tenant-a");
  assert.equal(profile.industry, "مقاولات");
  assert.equal(profile.team_size, "6");
  assert.equal(profile.brand_colors, "كحلي وذهبي");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM company_manual_versions WHERE tenant_slug='tenant-a' AND name='brand-style.md'").get().n, 1);

  // Re-applying the same approved task is idempotent: same rows, no new manual revision.
  const again = await applyBusinessProfile(env, "tenant-a", "task-1");
  assert.equal(again.ok, true);
  assert.equal(profileCount(raw), 3);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM company_manual_versions WHERE tenant_slug='tenant-a'").get().n, 1);

  // 4. A conflicting value is refused unless the owner asked to overwrite.
  openTask(raw, "task-2", JSON.stringify({ industry: "تشطيبات" }), "approved");
  const conflict = await applyBusinessProfile(env, "tenant-a", "task-2");
  assert.equal(conflict.ok, false);
  assert.match(conflict.detail, /القطاع/);
  assert.equal((await readBusinessProfile(env, "tenant-a")).industry, "مقاولات", "nothing was overwritten");

  raw.prepare("UPDATE company_tasks SET brief=? WHERE id='task-2'").run(JSON.stringify({ industry: "تشطيبات", overwrite: true }));
  const overwritten = await applyBusinessProfile(env, "tenant-a", "task-2");
  assert.equal(overwritten.ok, true, overwritten.detail);
  assert.equal((await readBusinessProfile(env, "tenant-a")).industry, "تشطيبات");

  // 5. Another tenant can never apply or read tenant A's profile task.
  const foreign = await applyBusinessProfile(env, "tenant-b", "task-1");
  assert.equal(foreign.ok, false);
  assert.deepEqual(await readBusinessProfile(env, "tenant-b"), {});
  await assert.rejects(() => readBusinessProfile(env, "Tenant A!"), /invalid_tenant_slug/);
});
