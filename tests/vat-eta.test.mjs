// Focused verification for the VAT-ETA working paper skill (deliverable module.ts).
// One fixture, four verifiable outcomes:
//   1. a row with no rate lands in the "غير متاح" bucket and is never assumed 14%
//   2. a document lacking an ETA-required field is listed as missing
//   3. no "submitted" status can be produced, and the review task stays in review
//   4. tenant B can never read or write tenant A's documents or tasks
// Run: node --test test.mjs   (Node 24 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readBusinessDocuments, saveVatWorkingPaper } from "../src/lib/skills/vat-eta.ts";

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

test("vat-eta: missing rate stays unavailable, ETA fields are checked, no submission, tenants stay apart", async () => {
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
    INSERT INTO business_documents(id,tenant_slug,kind,title,reference)
      VALUES ('doc-a-1','tenant-a','invoice_ref','فاتورة S-1','S-1');
  `);
  const env = { DB: d1(raw) };

  const taxpayer = {
    registrationNumber: "123456789", branchId: "0", activityCode: "5610",
    hasESealCertificate: true, erpRegisteredOnEta: true,
  };
  const base = {
    date: "2026-11-05", party: "عميل تجريبي", description: "خدمة", sellerId: "123456789",
    itemType: "GS1", itemCode: "10003752", unitType: "EA", quantity: 1, unitPrice: 1000,
  };
  const sales = [
    { ...base, invoice: "S-1", net: 1000, vat: 140, rate: 14, buyerType: "B", buyerId: "987654321" },
    // No rate, but a VAT amount: it must stay in the "غير متاح" bucket.
    { ...base, invoice: "S-2", net: 500, vat: 70 },
    // A business buyer without a registration number: an ETA-required field is missing.
    { ...base, invoice: "S-3", net: 1000, vat: 140, rate: 14, buyerType: "B" },
  ];
  const purchases = [
    { ...base, invoice: "P-1", net: 400, vat: 56, rate: 14, buyerType: "B", buyerId: "555555555" },
  ];
  const period = { from: "2026-11-01", to: "2026-11-30" };
  const now = new Date("2026-12-02T09:00:00Z");

  const saved = await saveVatWorkingPaper(env, "tenant-a", { period, taxpayer, sales, purchases, now });
  assert.equal(saved.ok, true, saved.detail);
  const paper = saved.paper;

  // ---- 1. VAT is grouped by a rate only when the data states one ----------
  const at14 = paper.sales.buckets.find(bucket => bucket.rate === 14);
  const noRate = paper.sales.buckets.find(bucket => bucket.rate === null);
  assert.equal(at14.count, 2, "S-1 and S-3 are the only 14% rows");
  assert.equal(at14.net, 2000, "the rate-less row is not priced at 14%");
  assert.equal(at14.vat, 280);
  assert.equal(noRate.label, "غير متاح");
  assert.equal(noRate.count, 1);
  assert.equal(noRate.vat, 70, "its stated VAT is kept, under an unavailable rate");
  assert.equal(paper.sales.rowsWithoutRate, 1);
  assert.ok(saved.reviewTaskId, saved.detail);
  assert.match(raw.prepare("SELECT result FROM company_tasks WHERE id=?").get(saved.reviewTaskId).result, /غير متاح/);
  assert.match(raw.prepare("SELECT result FROM company_tasks WHERE id=?").get(saved.reviewTaskId).result, /لم يتم تقديم/u);

  // ---- 2. A document without an ETA-required field is listed as missing ---
  const missingS3 = paper.missingDocuments.find(doc => doc.invoice === "S-3");
  assert.ok(missingS3, "S-3 is listed");
  assert.ok(missingS3.missing.includes("رقم تسجيل المشتري"));
  assert.equal(paper.missingDocuments.some(doc => doc.invoice === "S-1"), false, "a complete document is not listed");

  // ---- 3. No "submitted" status can be produced ---------------------------
  assert.equal(paper.status, "prepared_for_review");
  assert.equal(paper.etaSubmission, false);
  assert.equal(saved.status, "prepared_for_review");
  assert.equal(saved.etaSubmission, false);
  assert.doesNotMatch(saved.status, /submitted/iu);
  const task = raw.prepare("SELECT state,tenant_slug FROM company_tasks WHERE id=?").get(saved.reviewTaskId);
  assert.equal(task.state, "review", "the task is a review request, not a filing");
  assert.equal(task.tenant_slug, "tenant-a");

  // ---- 4. Tenant isolation ------------------------------------------------
  const tenantBDocuments = await readBusinessDocuments(env, "tenant-b");
  assert.deepEqual(tenantBDocuments, []);
  const crossTenantRead = await readBusinessDocuments(env, "tenant-a");
  assert.equal(crossTenantRead.some(doc => doc.id === "doc-a-1"), true);
  assert.equal(crossTenantRead.every(doc => doc.id !== saved.documentId || doc.kind === "report"), true);

  const other = await saveVatWorkingPaper(env, "tenant-b", { period, taxpayer, sales, purchases, now });
  assert.equal(other.ok, true, other.detail);
  assert.notEqual(other.documentId, saved.documentId, "the tenant is part of the id");
  assert.notEqual(other.reviewTaskId, saved.reviewTaskId);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 2);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 1);
  assert.equal(raw.prepare("SELECT tenant_slug FROM business_documents WHERE id=?").get(other.documentId).tenant_slug, "tenant-b");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(other.reviewTaskId).tenant_slug, "tenant-b");
});
