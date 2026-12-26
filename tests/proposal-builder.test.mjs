// Focused verification for the Proposal Builder skill (deliverable module.ts).
// One fixture, four verifiable outcomes:
//   1. the line totals add up to the stated subtotal
//   2. an unpriced line is a labelled placeholder, never EGP 0.00
//   3. VAT is a separate field, computed on the priced subtotal only
//   4. tenant B can never read or write tenant A's opportunity or document
// Run: node --test test.mjs   (Node 24 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { costProposal, readOpportunity, saveProposal } from "../src/lib/skills/proposal-builder.ts";

// Minimal D1 adapter over node:sqlite, shaped like the Worker's D1Database.
function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      const statement = () => db.prepare(sql);
      return {
        bind(...values) { args = values; return this; },
        async all() { return { results: statement().all(...args) }; },
        async first() { return statement().get(...args) ?? null; },
        async run() { return { meta: { changes: statement().run(...args).changes } }; },
      };
    },
  };
}

const count = (raw, sql, ...args) => raw.prepare(sql).get(...args)?.n ?? 0;

test("proposal: lines sum, placeholders stay unpriced, VAT is separate, tenants stay apart", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE business_opportunities (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, title TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'new', value_egp INTEGER, status TEXT NOT NULL DEFAULT 'open',
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE business_documents (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, kind TEXT NOT NULL,
      title TEXT NOT NULL, reference TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE company_tasks (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, role TEXT NOT NULL, brief TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', result TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO tenants(slug,status) VALUES ('tenant-a','active'),('tenant-b','active');
    INSERT INTO business_opportunities(id,tenant_slug,title,stage) VALUES
      ('opp-a','tenant-a','مشروع تجريبي أ','qualified'),
      ('opp-b','tenant-b','مشروع تجريبي ب','new');
  `);
  const env = { DB: d1(raw) };

  const discovery = {
    customerName: "عميل تجريبي",
    projectTitle: "تجهيز مكتب",
    requestSummary: "العميل عايز تجهيز المكتب الجديد.",
    scope: [
      { code: "design", quantity: 1 },
      { code: "install", quantity: 2 },
      { code: "training", quantity: 1 }, // no rate in the card: must stay unpriced
    ],
    notIncluded: ["الصيانة بعد التسليم"],
  };
  const rateCard = {
    currency: "EGP",
    vatPercent: 14,
    lines: [
      { code: "design", description: "تصميم", unit: "مشروع", unitPriceEgp: 10000 },
      { code: "install", description: "تركيب", unit: "يوم", unitPriceEgp: 2500 },
    ],
  };

  // ---- Costing: the arithmetic is exact and the absence is kept ------------
  const costing = costProposal({ discovery, rateCard });
  const lineSumMinor = costing.lines
    .filter(line => line.totalEgp !== null)
    .reduce((sum, line) => sum + Math.round(line.totalEgp * 100), 0);
  assert.equal(lineSumMinor, Math.round(costing.pricedSubtotalEgp * 100), "line totals equal the stated subtotal");
  assert.equal(costing.pricedSubtotalEgp, 15000);

  const training = costing.lines.find(line => line.code === "training");
  assert.equal(training.totalEgp, null, "an unpriced line has no amount");
  assert.notEqual(training.totalEgp, 0, "an unpriced line is never zero");
  assert.equal(training.placeholder, "السعر مطلوب من المالك");
  assert.equal(training.unitPriceEgp, null);
  assert.equal(costing.placeholderCount, 1);
  assert.equal(costing.complete, false);

  assert.equal(costing.vatEgp, 2100, "14% VAT on the priced subtotal");
  assert.equal(costing.totalEgp, 17100);
  assert.equal(costing.totalEgp, costing.pricedSubtotalEgp + costing.vatEgp, "VAT is added, not folded into the subtotal");
  assert.equal(costing.vatPercent, 14);

  // ---- Persistence: document linked to the opportunity, approval queued ---
  const saved = await saveProposal(env, "tenant-a", { opportunityId: "opp-a", discovery, rateCard, terms: { validityDays: 30 } });
  assert.equal(saved.ok, true, saved.detail);
  assert.equal(saved.approvalState, "review");
  assert.equal(saved.sendPerformed, false);
  assert.equal(saved.canSend, false);

  const document = raw.prepare("SELECT tenant_slug,kind,reference FROM business_documents WHERE id=?").get(saved.documentId);
  assert.equal(document.tenant_slug, "tenant-a");
  assert.equal(document.kind, "quotation");
  assert.match(document.reference, /opp:opp-a/);
  const approval = raw.prepare("SELECT tenant_slug,state FROM company_tasks WHERE id=?").get(saved.approvalTaskId);
  assert.equal(approval.tenant_slug, "tenant-a");
  assert.equal(approval.state, "review");
  assert.equal(raw.prepare("SELECT stage FROM business_opportunities WHERE id='opp-a'").get().stage, "quotation");

  // ---- Tenant isolation: B cannot see or write A's opportunity ------------
  assert.equal(await readOpportunity(env, "tenant-b", "opp-a"), null);
  const crossTenant = await saveProposal(env, "tenant-b", { opportunityId: "opp-a", discovery, rateCard });
  assert.equal(crossTenant.ok, false);
  assert.equal(crossTenant.detail, "opportunity_not_found_for_tenant");
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 0);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug='tenant-b'"), 0);

  // The same proposal under B's own opportunity is a separate, tenant-scoped record.
  const other = await saveProposal(env, "tenant-b", { opportunityId: "opp-b", discovery, rateCard });
  assert.equal(other.ok, true, other.detail);
  assert.notEqual(other.documentId, saved.documentId);
  assert.notEqual(other.approvalTaskId, saved.approvalTaskId);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 1);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 1);
  assert.equal(raw.prepare("SELECT tenant_slug FROM business_documents WHERE id=?").get(other.documentId).tenant_slug, "tenant-b");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(other.approvalTaskId).tenant_slug, "tenant-b");
});
