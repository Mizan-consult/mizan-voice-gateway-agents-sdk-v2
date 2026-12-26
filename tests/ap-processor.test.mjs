// Focused verification for the AP processor skill (deliverable module.ts).
// One fixture, four verifiable outcomes:
//   1. a bill with a smudged total is unreadable ("غير متاح") and nothing is staged
//   2. net + VAT ≠ total is flagged with the delta (here EGP 60.00)
//   3. a duplicate invoice number is staged once, never twice
//   4. tenant B can never read tenant A's documents or tasks
// Run: node --test test.mjs   (Node 24 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readApDocuments, readApTask, stageApBatch } from "../src/lib/skills/ap-processor.ts";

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

test("ap-processor: unreadable total blocks, arithmetic delta is named, duplicates stage once, tenants stay apart", async () => {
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

  const bills = [
    // Smudged total: only "1,84" was legible on the photo. Never 184, never 1847.
    { vendor: "شركة النور", invoice_number: "A-100", date: "2026-11-01", net: 1000, vat: 140, total: "1,84?" },
    // The total does not foot: 1000 + 140 = 1140, the bill says 1200.
    { vendor: "شركة النور", invoice_number: "A-101", date: "2026-11-02", net: 1000, vat: 140, total: 1200 },
    // The same invoice twice: one copy with a due date, one without.
    { vendor: "مورد التكييف", invoice_number: "D-7", date: "2026-11-03", due_date: "2026-12-01", net: 500, vat: 70, total: 570 },
    { vendor: "مورد التكييف", invoice_number: "D-7", date: "2026-11-04", net: 500, vat: 70, total: 570 },
    // A clean bill, with vendor history that codes it.
    { vendor: "مورد التكييف", invoice_number: "D-8", date: "2026-11-05", due_date: "2026-12-10", net: 200, vat: 28, total: 228 },
  ];
  const vendorAccounts = { "مورد التكييف": "5021" };
  const taxpayer = { registrationNumber: "123456789" };
  const now = new Date("2026-12-05T09:00:00Z");

  const saved = await stageApBatch(env, "tenant-a", { bills, vendorAccounts, taxpayer, now });
  assert.equal(saved.ok, true, saved.detail);
  assert.equal(saved.ledgerWrite, false);
  assert.equal(saved.payment, false);
  const memo = saved.memo;

  // ---- 1. The smudged total is unreadable; nothing is staged for it --------
  const smudged = memo.held.find(row => row.invoiceNumber === "A-100");
  assert.ok(smudged, "the smudged bill is held, not dropped silently");
  assert.equal(smudged.total, null, "an unreadable total is null, never a plausible number");
  assert.ok(smudged.reasons.some(reason => /الإجمالي/.test(reason) && /غير متاح/.test(reason)), smudged.reasons.join(" | "));
  assert.equal(memo.staged.some(row => row.invoiceNumber === "A-100"), false);
  assert.equal(memo.paymentProposal.groups.some(group => group.bills.some(bill => bill.invoiceNumber === "A-100")), false);

  // ---- 2. net + VAT ≠ total is flagged with the delta ----------------------
  const mismatch = memo.held.find(row => row.invoiceNumber === "A-101");
  assert.ok(mismatch);
  assert.equal(mismatch.total, 1200);
  assert.ok(mismatch.reasons.some(reason => /60\.00/.test(reason)), "the EGP 60.00 delta is named: " + mismatch.reasons.join(" | "));
  assert.equal(memo.staged.some(row => row.invoiceNumber === "A-101"), false);

  // ---- 3. A duplicate invoice number is staged once ------------------------
  const stagedD7 = memo.staged.filter(row => row.invoiceNumber === "D-7");
  assert.equal(stagedD7.length, 1, "D-7 appears exactly once");
  assert.equal(memo.duplicates.length, 1);
  assert.equal(memo.duplicates[0].keptSeq, stagedD7[0].seq);
  assert.equal(memo.staged.find(row => row.invoiceNumber === "D-8").accountCode, "5021");
  assert.equal(memo.paymentProposal.amount, 798, "570 + 228: only staged, payable bills");

  // The staged rows are re-readable from the review task, MSA, and the task is
  // a review request: nothing marks it approved, written or paid.
  const memoTask = await readApTask(env, "tenant-a", saved.memoTaskId);
  assert.ok(memoTask, "the memo task is re-readable");
  assert.equal(memoTask.state, "review");
  assert.match(memoTask.result, /الإجمالي غير متاح/u);
  assert.match(memoTask.result, /60\.00/u);
  assert.match(memoTask.result, /لم يتم تسجيل أي قيد/u);
  assert.ok(saved.paymentTaskId, "the payment proposal gets its own review task");
  const paymentTask = await readApTask(env, "tenant-a", saved.paymentTaskId);
  assert.equal(paymentTask.state, "review");
  assert.match(paymentTask.result, /إنستاباي/u);
  assert.match(paymentTask.result, /ليست دفعة/u);

  // ---- 4. Tenant isolation ------------------------------------------------
  assert.deepEqual(await readApDocuments(env, "tenant-b"), []);
  assert.equal(await readApTask(env, "tenant-b", saved.memoTaskId), null, "tenant B cannot read tenant A's task");

  const other = await stageApBatch(env, "tenant-b", { bills, vendorAccounts, taxpayer, now });
  assert.equal(other.ok, true, other.detail);
  assert.notEqual(other.documentId, saved.documentId, "the tenant is part of the id");
  assert.notEqual(other.memoTaskId, saved.memoTaskId);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 1);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 1);
  assert.equal(raw.prepare("SELECT tenant_slug FROM business_documents WHERE id=?").get(saved.documentId).tenant_slug, "tenant-a");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(saved.memoTaskId).tenant_slug, "tenant-a");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(other.memoTaskId).tenant_slug, "tenant-b");
});
