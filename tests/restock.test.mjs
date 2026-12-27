// Focused verification for the restock skill (deliverable module.ts).
// One fixture, the outcomes that matter:
//   1. approving the buy list alone sends no PO and writes no ledger row:
//      no document appears, and the PO and AP-memo gates stay in review
//   2. a missing unit cost keeps the PO total "غير متاح" (never a made-up sum)
//   3. the AP memo carries vendor, PO number, total and expected date only
//      when each is known
//   4. tenant B can never read or decide tenant A's documents or tasks
// Run: node --test test.mjs   (Node 24 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  NOT_AVAILABLE, decideRestockGate, formatEgp, readRestockDocuments, readRestockTask, stageRestock,
} from "../src/lib/skills/restock.ts";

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
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

test("restock: the buy-list approval alone sends nothing, an unknown cost keeps the total غير متاح, the AP memo is only as complete as its data, tenants stay apart", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE business_documents (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, kind TEXT NOT NULL,
      title TEXT NOT NULL, reference TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE company_tasks (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, role TEXT NOT NULL, brief TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', result TEXT,
      touched INTEGER NOT NULL DEFAULT (unixepoch()), created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO tenants(slug,status) VALUES ('tenant-a','active'),('tenant-b','active');
  `);
  const env = { DB: d1(raw) };

  const buyList = [
    // Two lines for one supplier; the second has no unit cost, so the PO total
    // cannot be known. The first has a lead time, the second does not, so the
    // PO expected date cannot be known either.
    { supplier: "مورد التكييف", item: "فلتر مكيف", sku: "AC-F1", quantity: 10, unit_cost: 120, lead_time_days: 5 },
    { supplier: "مورد التكييف", item: "كباس 2 حصان", sku: "AC-C2", quantity: 2 },
    // Complete, with a lead time: its total and expected date are known.
    { supplier: "شركة النور", item: "لمبة LED", sku: "L-9", quantity: 5, unit_cost: 80, lead_time_days: 3 },
    // No supplier: held, never attached to a PO.
    { item: "بند بدون مورد", quantity: 3, unit_cost: 10 },
  ];
  const vendorAccounts = { "مورد التكييف": "5021" };
  const now = new Date("2026-12-21T09:00:00Z");

  assert.equal(formatEgp(null), NOT_AVAILABLE);
  assert.equal(formatEgp(400), "EGP 400.00");

  const saved = await stageRestock(env, "tenant-a", { buyList, vendorAccounts, now });
  assert.equal(saved.ok, true, saved.detail);
  assert.equal(saved.sent, false);
  assert.equal(saved.ledgerWrite, false);
  assert.equal(saved.payment, false);
  const plan = saved.plan;

  // ---- 2. A missing unit cost keeps the PO total غير متاح ------------------
  assert.equal(plan.orders.length, 2);
  assert.equal(plan.held.length, 1);
  const ac = plan.orders.find(order => order.supplier === "مورد التكييف");
  const noor = plan.orders.find(order => order.supplier === "شركة النور");
  assert.ok(ac && noor);
  assert.equal(ac.total, null, "one line without a cost means no total");
  assert.equal(ac.totalLabel, NOT_AVAILABLE);
  assert.equal(ac.complete, false);
  assert.equal(ac.expectedDate, null, "one line without a lead time means no expected date");
  assert.equal(ac.expectedDateLabel, NOT_AVAILABLE);
  assert.equal(ac.knownTotal, 1200, "the known part is reported separately, never as the total");
  assert.equal(noor.total, 400);
  assert.equal(noor.totalLabel, "EGP 400.00");
  assert.equal(noor.expectedDate, "2026-12-24");
  assert.equal(plan.buyList.total, null, "the buy-list total is unknown while one PO is incomplete");
  assert.equal(plan.buyList.knownTotal, 400);
  assert.equal(plan.held[0].supplier, null);

  const acPoTask = saved.poTasks.find(task => task.supplier === "مورد التكييف");
  const noorPoTask = saved.poTasks.find(task => task.supplier === "شركة النور");
  assert.ok(acPoTask && noorPoTask && saved.apMemoTaskId && saved.buyListTaskId);

  // ---- 3. The AP memo carries each field only when it is known ------------
  const memoTask = await readRestockTask(env, "tenant-a", saved.apMemoTaskId);
  assert.equal(memoTask.state, "review");
  assert.equal(memoTask.role, "restock-ap-memo");
  assert.match(memoTask.result, /لم يتم تسجيل أي قيد/u);
  const rows = memoTask.result.split("\n").filter(line => line.startsWith("| "));
  const acRow = rows.find(line => line.includes("مورد التكييف"));
  const noorRow = rows.find(line => line.includes("شركة النور"));
  assert.ok(acRow && noorRow);
  assert.ok(acRow.includes(acPoTask.poNumber), "the PO number is on the memo");
  assert.ok(acRow.includes("5021"), "the owner's account code is carried");
  assert.ok(acRow.includes(NOT_AVAILABLE), "an unknown total or date is غير متاح");
  assert.equal(/EGP/u.test(acRow), false, "no invented total on an incomplete PO");
  assert.ok(noorRow.includes(noorPoTask.poNumber));
  assert.ok(noorRow.includes("EGP 400.00"));
  assert.ok(noorRow.includes("2026-12-24"));
  assert.ok(noorRow.includes(NOT_AVAILABLE), "an unknown account code stays غير متاح");

  const acPo = await readRestockTask(env, "tenant-a", acPoTask.taskId);
  assert.equal(acPo.state, "review");
  assert.match(acPo.result, /الإجمالي: غير متاح/u);
  assert.match(acPo.result, /لم يُرسل/u);

  // ---- 1. Approving the buy list alone sends no PO and writes no ledger row
  const documentsBefore = count(raw, "SELECT COUNT(*) AS n FROM business_documents");
  const tasksBefore = count(raw, "SELECT COUNT(*) AS n FROM company_tasks");
  const receipt = await decideRestockGate(env, "tenant-a", { taskId: saved.buyListTaskId, decision: "approve" });
  assert.equal(receipt.ok, true, receipt.detail);
  assert.equal(receipt.gate, "buy-list");
  assert.equal(receipt.sent, false);
  assert.equal(receipt.ledgerWrite, false);
  assert.equal(receipt.payment, false);
  assert.ok(receipt.awaitingSeparateApproval.includes("po"));
  assert.ok(receipt.awaitingSeparateApproval.includes("ap-memo"));
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents"), documentsBefore, "no document was created");
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM company_tasks"), tasksBefore, "no task was created");
  assert.equal((await readRestockTask(env, "tenant-a", acPoTask.taskId)).state, "review", "the PO gate is still separate");
  assert.equal((await readRestockTask(env, "tenant-a", saved.apMemoTaskId)).state, "review", "the AP gate is still separate");
  assert.equal((await readRestockTask(env, "tenant-a", saved.buyListTaskId)).state, "approved");

  // ---- 4. Tenant isolation ------------------------------------------------
  assert.deepEqual(await readRestockDocuments(env, "tenant-b"), []);
  assert.equal(await readRestockTask(env, "tenant-b", saved.buyListTaskId), null);
  const cross = await decideRestockGate(env, "tenant-b", { taskId: acPoTask.taskId, decision: "approve" });
  assert.equal(cross.ok, false);
  assert.equal((await readRestockTask(env, "tenant-a", acPoTask.taskId)).state, "review", "tenant B changed nothing");

  const other = await stageRestock(env, "tenant-b", { buyList, vendorAccounts, now });
  assert.equal(other.ok, true, other.detail);
  assert.notEqual(other.buyListTaskId, saved.buyListTaskId, "the tenant is part of the task id");
  assert.notEqual(other.documentIds.apMemo, saved.documentIds.apMemo, "the tenant is part of the document id");
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 3);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 3);
  assert.equal(raw.prepare("SELECT tenant_slug FROM business_documents WHERE id=?").get(saved.documentIds.apMemo).tenant_slug, "tenant-a");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(other.buyListTaskId).tenant_slug, "tenant-b");
});
