// Focused verification for the month-end prep skill (deliverable module.ts).
// One fixture, four verifiable outcomes:
//   1. same vendor and same amount within 5 days flags a possible duplicate,
//      while two splits of one document (one transaction id) never do;
//   2. a settlement whose amount differs from its ledger document by more
//      than the threshold is flagged with the delta;
//   3. a missing balance is "غير متاح" and is never rendered as zero;
//   4. tenant B can never read or write tenant A's documents or tasks.
// Run: node --test test.mjs   (Node 24 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { formatEgp, readBusinessDocuments, renderClosePrep, saveClosePrep } from "../src/lib/skills/month-end-prep.ts";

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

test("month-end-prep: duplicate within 5 days, settlement delta, missing balance stays unavailable, tenants stay apart", async () => {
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
      VALUES ('doc-a-1','tenant-a','invoice_ref','فاتورة INV-7','INV-7');
  `);
  const env = { DB: d1(raw) };

  const ledger = [
    // 1-2: the duplicate pair - same vendor, same amount, 3 days apart, two ids.
    { date: "2026-11-03", vendor: "شركة النور للتوريدات", amount: 1000, type: "expense", transaction_id: "EXP-1", has_attachment: true },
    { date: "2026-11-06", vendor: "شركة النور للتوريدات", amount: 1000, type: "expense", transaction_id: "EXP-2", has_attachment: false },
    // 3: matches a settlement exactly.
    { date: "2026-11-10", vendor: "مورد آخر", amount: 500, type: "invoice", invoice_number: "INV-7" },
    // 4: its settlement is 20 EGP short - a named delta, not a silent match.
    { date: "2026-11-15", vendor: "شركة دلتا", amount: 500, type: "invoice", invoice_number: "INV-9" },
    // 5: an expense with a matching uploaded receipt.
    { date: "2026-11-12", vendor: "سوبر ماركت", amount: 200, type: "expense", transaction_id: "EXP-3", has_attachment: false },
    // 6: no amount in the data - it must stay unavailable, never zero.
    { date: "2026-11-13", vendor: "مورد بدون مبلغ", type: "expense" },
    // 7: another currency - excluded and named, never converted.
    { date: "2026-11-14", vendor: "Global Vendor", amount: 100, currency: "USD", type: "expense" },
    // 8: outside the period - excluded and named.
    { date: "2026-10-30", vendor: "قديم", amount: 300, type: "expense" },
    // 9-10: two splits of ONE document - same transaction id, never duplicates.
    { date: "2026-11-18", vendor: "مورد مقسم", amount: 60, type: "expense", transaction_id: "SPLIT-1" },
    { date: "2026-11-18", vendor: "مورد مقسم", amount: 60, type: "expense", transaction_id: "SPLIT-1" },
  ];
  const settlements = [
    { date: "2026-11-10", amount: 500, reference: "INV-7", description: "تحصيل فاتورة" },
    { date: "2026-11-16", amount: 480, reference: "INV-9", description: "تحصيل ناقص" },
    { date: "2026-11-20", amount: 300, description: "إيداع بدون فاتورة" },
  ];
  const receipts = [{ date: "2026-11-12", vendor: "سوبر ماركت", amount: 200, file: "receipt-200.jpg" }];

  const period = { from: "2026-11-01", to: "2026-11-30" };
  const now = new Date("2026-12-02T09:00:00Z");
  const saved = await saveClosePrep(env, "tenant-a", { period, ledger, settlements, receipts, now });
  assert.equal(saved.ok, true, saved.detail);
  assert.equal(saved.verified, true);
  assert.equal(saved.status, "prepared_for_review");
  assert.equal(saved.externalWrite, false, "the skill never writes outside Mizan");
  const prep = saved.prep;

  // ---- 1. Duplicates: the 5-day window, and splits are not duplicates ------
  assert.equal(prep.duplicates.length, 1, "only the EXP-1/EXP-2 pair");
  const pair = prep.duplicates[0];
  assert.equal(pair.party, "شركة النور للتوريدات");
  assert.equal(pair.amount, 1000);
  assert.equal(pair.daysApart, 3);
  assert.deepEqual([pair.aLine, pair.bLine], [1, 2]);
  assert.equal(prep.duplicates.some(entry => entry.party === "مورد مقسم"), false, "splits of one document are not duplicates");

  // ---- 2. Settlement difference over the threshold carries its delta -------
  const short = prep.reconciliation.matches.find(match => match.settlement.reference === "INV-9");
  assert.ok(short, "the 480 settlement is reported, not dropped");
  assert.equal(short.status, "amount_difference");
  assert.equal(short.delta, -20, "480 - 500");
  assert.match(renderClosePrep(prep), /EGP -20\.00/u);
  const unmatched = prep.reconciliation.matches.find(match => match.status === "missing_in_ledger");
  assert.ok(unmatched, "the 300 deposit with no ledger row is flagged");

  // ---- 3. Missing balance is "غير متاح", never zero -----------------------
  assert.equal(prep.balances.status, "unavailable");
  assert.equal(prep.balances.opening, null);
  assert.equal(formatEgp(prep.balances.opening), "غير متاح");
  const document = renderClosePrep(prep);
  assert.match(document, /الرصيد الافتتاحي: غير متاح/u);
  assert.match(document, /الرصيد الختامي المعلن: غير متاح/u);
  const balanceSection = document.split("## رصيد الكشف")[1].split("## ")[0];
  assert.doesNotMatch(balanceSection, /EGP 0\.00/u, "a missing balance is never printed as zero");
  assert.match(document, /مورد بدون مبلغ/u);
  assert.match(document, /غير متاح/u);
  assert.match(saved.prep.period.from, /^2026-11-01$/u);

  // ---- 4. Tenant isolation ------------------------------------------------
  assert.deepEqual(await readBusinessDocuments(env, "tenant-b"), [], "tenant B sees none of tenant A's documents");
  const tenantADocuments = await readBusinessDocuments(env, "tenant-a");
  assert.equal(tenantADocuments.some(doc => doc.id === saved.documentId), true);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b' AND id=?", saved.documentId), 0);

  const other = await saveClosePrep(env, "tenant-b", { period, ledger, settlements, receipts, now });
  assert.equal(other.ok, true, other.detail);
  assert.notEqual(other.documentId, saved.documentId, "the tenant is part of the id");
  assert.notEqual(other.reviewTaskId, saved.reviewTaskId);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 2);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 1);
  assert.equal(raw.prepare("SELECT tenant_slug FROM business_documents WHERE id=?").get(other.documentId).tenant_slug, "tenant-b");
  assert.equal(raw.prepare("SELECT state,tenant_slug FROM company_tasks WHERE id=?").get(saved.reviewTaskId).state, "review");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(saved.reviewTaskId).tenant_slug, "tenant-a");
});
