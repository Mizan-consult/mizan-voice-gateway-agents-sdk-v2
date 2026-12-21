// Focused verification for pay-the-bills (deliverable module.ts).
// One fixture, four verifiable outcomes:
//   1. the coding approval is a prerequisite and never a payment: with the
//      ap-processor memo approved, the run and its execution are staged as two
//      separate `review` tasks, and approving the run does not execute anything
//   2. a run with an unknown cash balance is refused, never assumed sufficient
//      (a tight balance is the only one that proposes with a qualification)
//   3. a duplicate bill is paid once, and a bill already paid is not paid again
//   4. tenant B can never read tenant A's documents or tasks
// Run: node --test test.mjs   (Node 24 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { executionGate, readPayBillsDocuments, readPayBillsTask, stagePaymentRun } from "../src/lib/skills/pay-the-bills.ts";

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

test("pay-the-bills: coding approval pays nothing, unknown cash is refused, duplicates pay once, tenants stay apart", async () => {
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
    INSERT INTO company_tasks (id,tenant_slug,role,brief,state,result)
      VALUES ('ap-task-1','tenant-a','ap-processor','مراجعة مذكرة فواتير الموردين','review','مذكرة القيد');
  `);
  const env = { DB: d1(raw) };

  const bills = [
    // The same invoice twice: one payment, never two.
    { vendor: "مورد التكييف", invoice_number: "D-7", due_date: "2026-12-01", total: 570 },
    { vendor: "مورد التكييف", invoice_number: "D-7", due_date: "2026-12-01", total: 570 },
    { vendor: "شركة النور", invoice_number: "A-100", due_date: "2026-12-03", total: 1000 },
    // Already settled in the ledger: never paid again.
    { vendor: "مورد التكييف", invoice_number: "D-8", due_date: "2026-12-10", total: 228 },
  ];
  const knownPaidInvoices = [{ vendor: "مورد التكييف", invoiceNumber: "D-8" }];
  // Covers the EGP 1,570.00 run, but the worst case (1,400.00) does not: tight.
  const cash = { balanceEgp: 1700, lowEgp: 1400 };
  const now = new Date("2026-12-05T09:00:00Z");

  // ---- 1. The coding approval gates, and is not a payment ----------------
  const blocked = await stagePaymentRun(env, "tenant-a", { bills, knownPaidInvoices, cash, approvedTaskId: "ap-task-1", now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.detail, "bills_not_approved");
  assert.ok(!blocked.runTaskId, "no payment run is staged before the coding approval");

  raw.prepare("UPDATE company_tasks SET state='approved' WHERE id='ap-task-1'").run();
  const staged = await stagePaymentRun(env, "tenant-a", { bills, knownPaidInvoices, cash, approvedTaskId: "ap-task-1", now });
  assert.equal(staged.ok, true, staged.detail);
  assert.equal(staged.proposed, true);
  assert.equal(staged.payment, false);
  assert.equal(staged.bankCall, false);
  assert.equal(staged.ledgerWrite, false);
  assert.ok(staged.runTaskId && staged.executionTaskId, "two separate approval tasks");

  const runTask = await readPayBillsTask(env, "tenant-a", staged.runTaskId);
  const executionTask = await readPayBillsTask(env, "tenant-a", staged.executionTaskId);
  assert.equal(runTask.role, "pay-the-bills");
  assert.equal(runTask.state, "review");
  assert.equal(executionTask.state, "review");
  assert.match(runTask.result, /لم يتم أي تحويل/u);
  assert.match(executionTask.result, /لا تنفذ قبل اعتماد الدفعة/u);

  let gate = await executionGate(env, "tenant-a", staged.runTaskId, staged.executionTaskId);
  assert.equal(gate.ready, false);
  assert.equal(gate.separateApprovals, 2);
  assert.equal(gate.performedByThisSkill, false);
  // The owner approves the run in the portal: the execution approval stays separate.
  raw.prepare("UPDATE company_tasks SET state='approved' WHERE id=?").run(staged.runTaskId);
  gate = await executionGate(env, "tenant-a", staged.runTaskId, staged.executionTaskId);
  assert.equal(gate.runApproved, true);
  assert.equal(gate.executionApproved, false);
  assert.equal(gate.ready, false);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM company_tasks WHERE state='paid'"), 0);

  // ---- 2. Unknown cash is refused, never assumed sufficient --------------
  const unknown = await stagePaymentRun(env, "tenant-a", { bills, knownPaidInvoices, cash: {}, now });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.proposed, false);
  assert.equal(unknown.status, "cash_required");
  assert.equal(unknown.run.cash.state, "unknown");
  assert.equal(unknown.run.cash.balanceEgp, null);
  assert.equal(unknown.run.cash.remainingEgp, null, "no balance is invented");
  assert.match(unknown.detail, /غير متاح/u);
  assert.ok(!unknown.runTaskId && !unknown.executionTaskId, "no approval task without a cash check");
  assert.equal(unknown.run.totalEgp, 1570, "the run total is computed; coverage is what stays unknown");

  // ---- 3. Duplicates and already-paid bills pay once ---------------------
  assert.equal(staged.run.totalEgp, 1570);
  assert.equal(staged.run.bills.filter(bill => bill.invoiceNumber === "D-7").length, 1);
  assert.equal(staged.run.bills.some(bill => bill.invoiceNumber === "D-8"), false);
  assert.equal(staged.run.duplicates.length, 1);
  assert.equal(staged.run.alreadyPaid.length, 1);
  assert.equal(staged.run.cash.state, "tight");
  assert.equal(staged.run.cash.remainingEgp, 130);
  assert.equal(staged.run.bills.find(bill => bill.invoiceNumber === "D-7").amount, 570);

  // ---- 4. Tenant isolation ------------------------------------------------
  assert.deepEqual(await readPayBillsDocuments(env, "tenant-b"), []);
  assert.equal(await readPayBillsTask(env, "tenant-b", staged.runTaskId), null, "tenant B cannot read tenant A's task");
  const other = await stagePaymentRun(env, "tenant-b", { bills, knownPaidInvoices, cash, now });
  assert.equal(other.ok, true, other.detail);
  assert.notEqual(other.documentId, staged.documentId, "the tenant is part of the id");
  assert.notEqual(other.runTaskId, staged.runTaskId);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 1);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 1);
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(staged.runTaskId).tenant_slug, "tenant-a");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(other.runTaskId).tenant_slug, "tenant-b");
});
