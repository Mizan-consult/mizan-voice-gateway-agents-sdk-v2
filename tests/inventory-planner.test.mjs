// Focused verification for the inventory planner skill (deliverable module.ts).
// One fixture (28 days of sales, a stock count as of the last day), four
// verifiable outcomes:
//   1. 10 units at 2/day with a 14-day lead time is "past the point of no
//      return": 5 days of cover
//   2. the reorder is sized on the 28-day rate, never on a 7-day spike
//   3. a product with one week of history is "بيانات غير كافية", not a
//      confident velocity
//   4. tenant isolation: remembered vendor terms, documents and tasks of one
//      tenant are invisible to another
// Run: node --test test.mjs   (Node 24 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  planInventory, readInventoryDocuments, readInventoryTask, readVendorTerms,
  renderInventoryPlan, saveVendorTerms, stageInventoryPlan,
} from "../src/lib/skills/inventory-planner.ts";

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

const END = "2026-12-05";
const day = (offset) => new Date(Date.parse(END + "T00:00:00Z") + offset * 86400000).toISOString().slice(0, 10);
const NOW = new Date("2026-12-05T09:00:00Z");

test("inventory-planner: past the point of no return, reorder on the 28-day rate, insufficient history, tenant isolation", async () => {
  // ---- Fixture: 28 days ending END ---------------------------------------
  const sales = ["sku,date,units"];
  for (let offset = -27; offset <= 0; offset++) {
    const date = day(offset);
    sales.push(`FLT-1,${date},2`);                              // steady 2/day
    sales.push(`FLT-2,${date},${offset >= -6 ? 5 : 1}`);        // 28d: 2/day, 7d: 5/day
    if (offset >= -6) sales.push(`FLT-3,${date},3`);            // one week of history only
  }
  const salesCsv = sales.join("\n");
  const stockCsv = [
    "sku,name,on_hand,unit_cost,vendor,lead_time_days,on_order,as_of",
    "FLT-1,فلتر هواء,10,3.70,مورد أ,14,0,2026-12-05",
    "FLT-2,سير ماكينة,100,10,مورد ب,7,0,2026-12-05",
    "FLT-3,طلمبة مياه,40,25,مورد أ,,0,2026-12-05",
  ].join("\n");

  const plan = planInventory({ tenantSlug: "tenant-a", salesCsv, stockCsv, now: NOW });
  const line = (sku) => plan.lines.find(row => row.sku === sku);

  // ---- 1. Past the point of no return: 10 units at 2/day, 14-day lead ----
  const filter = line("FLT-1");
  assert.equal(filter.velocity28, 2, "56 units in 28 days");
  assert.equal(filter.daysOfCover, 5, "10 units / 2 per day");
  assert.equal(filter.urgency, "past", "5 days of cover cannot wait for a 14-day lead time");
  assert.equal(filter.stockoutDate, "2026-12-10");
  assert.match(renderInventoryPlan(plan), /فات وقت الطلب/u);

  // ---- 2. The reorder is sized on the 28-day rate, not the 7-day spike ---
  const belt = line("FLT-2");
  assert.equal(belt.velocity28, 2);
  assert.equal(belt.velocity7, 5, "35 units in the last 7 days");
  assert.equal(belt.stockoutVelocity, 5, "stockout date uses the higher rate");
  assert.equal(belt.daysOfCover, 20, "100 units / 5 per day");
  assert.equal(belt.sizingVelocity, 2, "the order uses the 28-day rate");
  assert.equal(belt.reorderQuantity, 34, "(60 + 7) × 2 − 100 = 34");
  assert.notEqual(belt.reorderQuantity, 235, "sized on 5/day would have been (60 + 7) × 5 − 100");
  assert.equal(filter.reorderQuantity, 138, "(60 + 14) × 2 − 10 = 138");
  assert.equal(filter.reorderCostEgp, 510.6, "138 × EGP 3.70");

  // ---- 3. One week of history is "بيانات غير كافية", not a velocity -----
  const pump = line("FLT-3");
  assert.equal(pump.insufficientHistory, true);
  assert.equal(pump.velocity28, null, "no confident 28-day rate from 7 days");
  assert.equal(pump.velocity7, null);
  assert.equal(pump.urgency, "insufficient");
  assert.equal(pump.stockoutDate, null, "never a stockout date for an unreliable rate");
  assert.equal(pump.reorderQuantity, null);
  assert.match(renderInventoryPlan(plan), /بيانات غير كافية/u);
  assert.match(renderInventoryPlan(plan), /FLT-3/u);

  // ---- 4. Tenant isolation ------------------------------------------------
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
  raw.exec(readFileSync(new URL("../migration-048.sql", import.meta.url), "utf8"));
  const env = { DB: d1(raw) };

  const saved = await saveVendorTerms(env, "tenant-a", [{ vendor: "مورد ج", leadTimeDays: 21, packSize: null, moqUnits: null, moqAmountEgp: null }]);
  assert.equal(saved.saved, 1);
  assert.equal((await readVendorTerms(env, "tenant-a")).terms.length, 1);
  assert.deepEqual((await readVendorTerms(env, "tenant-b")).terms, [], "tenant B cannot read tenant A's terms");
  assert.equal(raw.prepare("SELECT tenant_slug FROM inventory_vendor_terms").get().tenant_slug, "tenant-a");

  const staged = await stageInventoryPlan(env, "tenant-a", { salesCsv, stockCsv, now: NOW });
  assert.equal(staged.ok, true, staged.detail);
  assert.equal(staged.externalWrite, false);
  assert.equal(staged.poSent, false);
  assert.ok(staged.taskId, "the review task is staged");
  assert.equal(await readInventoryTask(env, "tenant-b", staged.taskId), null, "tenant B cannot read tenant A's task");
  assert.deepEqual(await readInventoryDocuments(env, "tenant-b"), []);
  assert.equal((await readInventoryDocuments(env, "tenant-a")).length, 1);

  // The same supplier name under tenant B inherits nothing from tenant A.
  const stockForJ = "sku,name,on_hand,unit_cost,vendor,on_order,as_of\nFLT-1,فلتر هواء,10,3.70,مورد ج,0,2026-12-05";
  const planA = planInventory({ tenantSlug: "tenant-a", salesCsv, stockCsv: stockForJ, vendorTerms: (await readVendorTerms(env, "tenant-a")).terms, now: NOW });
  const planB = planInventory({ tenantSlug: "tenant-b", salesCsv, stockCsv: stockForJ, vendorTerms: (await readVendorTerms(env, "tenant-b")).terms, now: NOW });
  assert.equal(planA.lines[0].leadTimeDays, 21, "tenant A's remembered lead time applies to tenant A");
  assert.equal(planB.lines[0].leadTimeDays, null, "tenant B does not inherit it");
});
