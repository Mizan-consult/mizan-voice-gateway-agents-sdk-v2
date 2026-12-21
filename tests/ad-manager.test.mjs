// Focused verification for the ad-manager skill module.
//
// Run from this folder:  node --test test.mjs
// (Node 24 strips the TypeScript types; module.ts has no runtime imports.)
//
// What it proves, on dummy data only:
//   1. a two-campaign CSV gives platform counts and CRM counts in separate
//      fields, with no blended ROI anywhere;
//   2. a campaign with spend and zero tracked sales is flagged as
//      "no attributed sales" with cost per sale "غير متاح", never 0 ROI;
//   3. tenant isolation: another tenant's CRM row is ignored, a malformed slug
//      is refused, and an approval task opened for tenant A is invisible to B.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { analyzeAds, metricOf, NOT_AVAILABLE, openApprovalTask, readApprovalTask } from "../src/lib/skills/ad-manager.ts";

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

test("platform and CRM stay separate, zero sales is not 0 ROI, tenants stay apart", async () => {
  const csv = [
    "platform,campaign,spend,impressions,clicks,leads,sales",
    "Meta,تكييف الصيف,1200,40000,800,20,0",
    "TikTok,عرض الشتاء,3000,60000,1500,30,6",
  ].join("\n");
  const crm = [
    { tenant_slug: "tenant-a", campaign: "تكييف الصيف", leads: 18, sales: 0 },
    { tenant_slug: "tenant-a", campaign: "عرض الشتاء", leads: 28, sales: 4 },
    // Another tenant's row: never read for tenant A, however large it is.
    { tenant_slug: "tenant-b", campaign: "عرض الشتاء", leads: 999, sales: 999 },
  ];
  const analysis = analyzeAds("tenant-a", { csv, crm, as_of: "2026-05-01" });

  const summer = analysis.campaigns.find(campaign => campaign.campaign === "تكييف الصيف");
  const winter = analysis.campaigns.find(campaign => campaign.campaign === "عرض الشتاء");
  assert.ok(summer && winter, "both campaigns are read");
  assert.deepEqual([...analysis.platforms].sort(), ["Meta (فيسبوك/إنستجرام)", "TikTok"].sort());

  // 1) Platform counts and CRM counts are separate fields, never one number.
  assert.equal(winter.counts.leads, 30);
  assert.equal(winter.counts.sales, 6);
  assert.equal(winter.crm.leads, 28);
  assert.equal(winter.crm.sales, 4);
  assert.equal(winter.attribution.gap_sales, -2);
  assert.equal(metricOf(winter, "cps").value, 500);            // 3000 / 6, platform
  assert.equal(winter.crm.cost_per_sale_egp, 750);             // 3000 / 4, CRM
  assert.notEqual(winter.crm.cost_per_sale_egp, metricOf(winter, "cps").value);
  for (const key of ["roi", "roas", "blended_roi", "return_on_spend"]) {
    assert.equal(Object.hasOwn(winter, key), false, `no ${key} field`);
    assert.equal(Object.hasOwn(summer, key), false, `no ${key} field`);
  }
  assert.match(analysis.roi_note, /ROI/);

  // 2) Spend with zero tracked sales: "no attributed sales", cost per sale unavailable.
  assert.ok(summer.flags.some(flag => flag.id === "no_attributed_sales"));
  assert.match(summer.flags.find(flag => flag.id === "no_attributed_sales").detail_ar, /0 ROI/);
  assert.equal(metricOf(summer, "cps").value, null);
  assert.equal(metricOf(summer, "cps").display, NOT_AVAILABLE);
  // Each ratio names the base it can actually touch.
  assert.equal(metricOf(summer, "ctr").base.id, "impressions");
  assert.equal(metricOf(summer, "cpl").base.id, "leads");
  assert.equal(metricOf(summer, "cps").base.id, "sales");

  // 3) Tenant isolation in the analysis.
  assert.equal(summer.crm.sales, 0);
  assert.equal(winter.crm.sales, 4);
  assert.ok(!JSON.stringify(analysis.campaigns).includes("999"), "tenant B's CRM row never leaks");
  assert.throws(() => analyzeAds("tenant-a' OR 1=1 --", { csv, crm }), /invalid_tenant_slug/);

  // 3b) Tenant isolation in the one D1 write: the approval gate.
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE company_tasks (
    id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, role TEXT NOT NULL,
    brief TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', result TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()));`);
  const env = { DB: d1(raw) };
  const recommendation = analysis.recommendations.find(item => item.campaign === "تكييف الصيف");
  assert.ok(recommendation, "the no-sales campaign gets a recommendation");
  assert.equal(recommendation.approval_required, true);
  assert.match(recommendation.approval_task.result, /الموافقة/);
  const opened = await openApprovalTask(env, "tenant-a", recommendation.approval_task);
  assert.equal(opened.ok, true);
  const saved = await readApprovalTask(env, "tenant-a", opened.id);
  assert.equal(saved.state, "review");
  assert.equal(await readApprovalTask(env, "tenant-b", opened.id), null);
  const again = await openApprovalTask(env, "tenant-a", recommendation.approval_task);
  assert.equal(again.id, opened.id, "the same change opens one task, not two");
  await assert.rejects(openApprovalTask(env, "tenant-b", recommendation.approval_task), /tenant_mismatch/);
});
