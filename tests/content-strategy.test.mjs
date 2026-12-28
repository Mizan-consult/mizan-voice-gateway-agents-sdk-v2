// Focused verification for the Content Strategy skill (deliverable module.ts).
// One fixture, three properties the brief must never lose:
//   1. the higher-revenue product leads the push list;
//   2. the JSON carries no invented metric: every number is the fixture's or
//      derived from it, and what the fixture does not have is null / "غير متاح";
//   3. every D1 row is tenant-scoped: tenant B cannot read tenant A's brief.
// Dummy data only. Run: node --test test.mjs   (Node 24 strips the TS types)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  NOT_AVAILABLE, buildContentBrief, readContentBriefReceipt, readSalesCsv, saveContentBrief,
} from "../src/lib/skills/content-strategy.ts";

// Minimal D1 adapter over an in-memory SQLite database, same shape as the repo harness.
function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() {
          const result = db.prepare(sql).run(...args);
          return { meta: { changes: Number(result.changes) } };
        },
      };
    },
  };
}

const count = (raw, sql, ...args) => raw.prepare(sql).get(...args)?.n ?? 0;

// Fixed "today" in Africa/Cairo: 2026-12-19.
const NOW = new Date("2026-12-19T09:00:00+02:00");

// Two products: the sneakers earn four times the bags, so they must lead.
const FIXTURE_CSV = `Product,Date,Revenue,Quantity
شنطة جلد,2026-12-01,5000,10
كوتشي,2026-12-02,20000,4
`;

test("content-strategy: higher revenue leads the push, numbers are only the fixture's, tenants stay apart", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE business_documents (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, kind TEXT NOT NULL,
      title TEXT NOT NULL, reference TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE company_tasks (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, role TEXT NOT NULL, brief TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', result TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO tenants(slug,status) VALUES ('tenant-a','active'),('tenant-b','active');
  `);
  const env = { DB: d1(raw) };

  // ---- 1. The brief: higher revenue is pushed ------------------------------
  const sales = readSalesCsv(FIXTURE_CSV);
  assert.equal(sales.rows.length, 2);
  const brief = buildContentBrief(sales, { tenantSlug: "tenant-a", now: NOW });

  // It is JSON: serialize and parse exactly as a downstream tool would.
  const parsed = JSON.parse(JSON.stringify(brief));
  const sneakers = parsed.topics.find(topic => topic.topic === "كوتشي");
  const bags = parsed.topics.find(topic => topic.topic === "شنطة جلد");
  assert.ok(sneakers && bags);
  assert.equal(sneakers.decision, "push", "the higher-revenue product leads the push list");
  assert.equal(sneakers.rank, 1);
  assert.notEqual(bags.decision, "push");

  // ---- 2. No invented metric ----------------------------------------------
  // Every amount and count is exactly a fixture value...
  assert.equal(sneakers.revenueEgp, 20000);
  assert.equal(bags.revenueEgp, 5000);
  assert.equal(sneakers.units, 4);
  assert.equal(bags.units, 10);
  // ...or arithmetic on the fixture (20,000 / 25,000 = 80%).
  assert.equal(sneakers.shareOfRevenuePct, 80);
  assert.equal(bags.shareOfRevenuePct, 20);
  const fixtureRevenues = new Set([20000, 5000]);
  const fixtureUnits = new Set([4, 10]);
  for (const topic of parsed.topics) {
    if (topic.revenueEgp !== null) assert.ok(fixtureRevenues.has(topic.revenueEgp), "no revenue outside the fixture");
    if (topic.units !== null) assert.ok(fixtureUnits.has(topic.units), "no unit count outside the fixture");
    // No reach, follower or conversion number exists in Mizan's data here.
    assert.equal(topic.reach, undefined);
    assert.equal(topic.followers, undefined);
    assert.equal(topic.conversion, undefined);
  }
  // One 30-day window of dated rows: no previous period, so no trend claim.
  assert.equal(sneakers.trend, NOT_AVAILABLE);
  // No owner-supplied seasonality: it is unavailable, never a benchmark.
  assert.equal(parsed.seasonalityStatus, NOT_AVAILABLE);
  assert.deepEqual(parsed.seasonalNotes, []);
  // Nothing is published or written outside Mizan.
  assert.equal(parsed.externalExecution, false);
  assert.equal(parsed.publishPerformed, false);

  // ---- 3. Tenant isolation ------------------------------------------------
  const saved = await saveContentBrief(env, "tenant-a", { sales, now: NOW });
  assert.equal(saved.ok, true, saved.detail);
  assert.equal(saved.approvalState, "review", "publishing waits for the owner's approval");
  assert.equal(saved.publishPerformed, false);
  assert.equal(raw.prepare("SELECT tenant_slug,kind FROM business_documents WHERE id=?").get(saved.documentId).tenant_slug, "tenant-a");
  const approval = raw.prepare("SELECT tenant_slug,role,state FROM company_tasks WHERE id=?").get(saved.approvalTaskId);
  assert.equal(approval.tenant_slug, "tenant-a");
  assert.equal(approval.role, "content-strategy");
  assert.equal(approval.state, "review");
  // The artifact summary is bounded and keeps the JSON for downstream tools.
  const result = raw.prepare("SELECT result FROM company_tasks WHERE id=?").get(saved.approvalTaskId).result;
  assert.ok(result.length <= 8000);
  assert.match(result, /خطة محتوى/);
  assert.ok(result.includes('"decision":"push"'));
  assert.ok(result.includes(saved.approvalTaskId), "the artifact names the approval it waits on");

  // Tenant B cannot read A's brief...
  assert.equal(await readContentBriefReceipt(env, "tenant-b", saved.documentId), null);
  // ...and the same input under B is a separate record, never A's row.
  const other = await saveContentBrief(env, "tenant-b", { sales, now: NOW });
  assert.equal(other.ok, true, other.detail);
  assert.notEqual(other.documentId, saved.documentId);
  assert.notEqual(other.approvalTaskId, saved.approvalTaskId);
  assert.equal((await readContentBriefReceipt(env, "tenant-a", saved.documentId)).id, saved.documentId);
  assert.equal((await readContentBriefReceipt(env, "tenant-b", other.documentId)).id, other.documentId);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 1);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 1);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug='tenant-a'"), 1);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug='tenant-b'"), 1);
  // An invalid tenant is refused before any query.
  assert.equal((await saveContentBrief(env, "Tenant A!", { sales, now: NOW })).ok, false);
});
