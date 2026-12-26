// Focused verification for the reactivate skill module.
//
// Run from this folder:  node --test test.mjs
// (Node 24 strips the TypeScript types; module.ts has no runtime imports.)
//
// One scenario, five things it must prove:
//   1. rhythm is per customer, not an average: a quarterly buyer silent
//      7 months outranks an annual buyer silent 3 months, even though the
//      annual relationship is worth ten times more;
//   2. the annual buyer, still inside their own rhythm, is not contacted;
//   3. a customer with an open complaint gets no draft, only a stop and an
//      owner follow-up;
//   4. a customer whose amounts are missing has lifetime "غير متاح", not zero;
//   5. tenant isolation: a foreign customer is rejected by count, never ranked,
//      never drafted, never in the digest, and a foreign follow-up writes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { analyzeReactivation, applyReactivateActions } from "../src/lib/skills/reactivate.ts";

const TENANT = "tenant-a";
const NOW = "2026-12-19T09:00:00Z";
const at = iso => Math.floor(Date.parse(iso) / 1000);
const buy = (iso, amount, item) => ({
  at: at(iso),
  ...(amount === undefined ? {} : { amount_egp: amount }),
  ...(item ? { item } : {}),
});

test("own rhythm outranks raw value, a complaint stops the draft, a missing value stays غير متاح, tenants stay apart", async () => {
  const report = analyzeReactivation({
    tenant_slug: TENANT,
    now: NOW,
    customers: [
      // Quarterly rhythm (~91 days), silent 7 months: 3 purchases, 3,000 EGP.
      { tenant_slug: TENANT, customer_ref: "cust-q", name: "سارة", purchases: [
        buy("2025-11-15T10:00:00Z", 1000, "فلتر"),
        buy("2026-02-14T10:00:00Z", 1000, "بُن"),
        buy("2026-05-15T10:00:00Z", 1000, "ماكينة قهوة"),
      ] },
      // Annual rhythm, silent 3 months: inside their own pattern, 30,000 EGP.
      { tenant_slug: TENANT, customer_ref: "cust-a", name: "محمود", purchases: [
        buy("2024-09-01T10:00:00Z", 10000),
        buy("2025-09-01T10:00:00Z", 10000),
        buy("2026-09-01T10:00:00Z", 10000),
      ] },
      // Quarterly rhythm, silent 7 months, but an open complaint.
      { tenant_slug: TENANT, customer_ref: "cust-c", name: "هالة",
        complaint: "الشحنة اتأخرت أسبوعين ومحدش رد",
        purchases: [
          buy("2025-11-20T10:00:00Z", 700),
          buy("2026-02-20T10:00:00Z", 700),
          buy("2026-05-20T10:00:00Z", 700),
        ] },
      // Two purchases, no amounts at all.
      { tenant_slug: TENANT, customer_ref: "cust-n", name: "كريم", purchases: [
        buy("2026-04-01T10:00:00Z"),
        buy("2026-05-01T10:00:00Z"),
      ] },
      // Another tenant's customer, with a huge value that must never leak.
      { tenant_slug: "tenant-b", customer_ref: "cust-b", name: "عميل تاني", purchases: [
        buy("2026-01-01T10:00:00Z", 99999),
      ] },
    ],
  });

  // 1) Rhythm first: the quarterly buyer ranks above the annual one.
  const order = report.ranked.map(row => row.customer_ref);
  assert.ok(order.indexOf("cust-q") >= 0 && order.indexOf("cust-a") >= 0);
  assert.ok(order.indexOf("cust-q") < order.indexOf("cust-a"),
    "a customer 2.4x past their own rhythm outranks a richer one still inside theirs");
  const quarterly = report.ranked.find(row => row.customer_ref === "cust-q");
  assert.equal(quarterly.basis, "own-median");
  assert.ok(quarterly.current_gap_days > quarterly.normal_interval_days);
  assert.ok(quarterly.overdue_ratio > 2);
  assert.equal(quarterly.lifetime_egp, 3000);

  // 2) The annual buyer is not quiet and is not contacted.
  const annual = report.ranked.find(row => row.customer_ref === "cust-a");
  assert.equal(annual.read, "on-rhythm");
  assert.ok(!report.quiet_customers.some(row => row.customer_ref === "cust-a"));
  assert.ok(!report.drafts.some(draft => draft.customer_ref === "cust-a"));

  // A draft exists for the quiet quarterly buyer: real reference, no invented discount.
  const quarterlyDraft = report.drafts.find(draft => draft.customer_ref === "cust-q");
  assert.ok(quarterlyDraft);
  assert.match(quarterlyDraft.text, /ماكينة قهوة/);
  assert.doesNotMatch(quarterlyDraft.text, /خصم|%|مجان/);
  assert.equal(quarterlyDraft.requires_approval, true);
  assert.equal(quarterlyDraft.approval.surface, "company_task_review");
  assert.equal(quarterlyDraft.approval.state, "review");
  assert.equal(quarterlyDraft.approval.send_tool, "owner_confirms_in_dashboard");

  // 3) The complaint stops the sequence: no draft, a stop, an owner follow-up.
  assert.ok(!report.drafts.some(draft => draft.customer_ref === "cust-c"));
  const stop = report.stopped.find(entry => entry.customer_ref === "cust-c");
  assert.ok(stop);
  assert.equal(stop.reason, "complaint");
  assert.equal(stop.suppressed_message, true);
  assert.match(stop.detail, /شكوى/);
  const followup = report.owner_followups.find(entry => entry.customer_ref === "cust-c");
  assert.ok(followup);
  assert.equal(followup.priority, "high");
  assert.equal(followup.task.assignee, "owner");

  // 4) Missing amounts are "غير متاح", never zero.
  const noAmounts = report.ranked.find(row => row.customer_ref === "cust-n");
  assert.equal(noAmounts.lifetime_egp, null);
  assert.equal(noAmounts.lifetime_label, "غير متاح");
  assert.doesNotMatch(noAmounts.lifetime_label, /0 EGP/);

  // 5) Tenant isolation.
  assert.equal(report.rejected_foreign, 1);
  assert.ok(report.ranked.every(row => row.tenant_slug === TENANT));
  assert.ok(report.drafts.every(draft => draft.tenant_slug === TENANT));
  assert.ok(report.owner_followups.every(entry => entry.tenant_slug === TENANT));
  assert.doesNotMatch(report.digest, /عميل تاني|cust-b|99,999/);

  // A domestic follow-up writes one task; a foreign one writes nothing.
  const writes = [];
  const deps = { scheduleTask: async input => { writes.push(input); return { ok: true, id: "task-1", detail: "written", available: true }; } };
  const receipts = await applyReactivateActions(deps, TENANT, [followup]);
  assert.equal(receipts[0].ok, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].sourceId, "cust-c");
  const foreign = await applyReactivateActions(deps, TENANT, [{ ...followup, tenant_slug: "tenant-b", customer_ref: "cust-b" }]);
  assert.equal(writes.length, 1, "a foreign follow-up writes nothing");
  assert.equal(foreign[0].ok, false);
  assert.match(foreign[0].detail, /منشأة أخرى/);
});

test("an unreadable amount stays غير متاح while a real zero renders 0 EGP", () => {
  const report = analyzeReactivation({
    tenant_slug: TENANT,
    now: NOW,
    customers: [
      // Three purchases, amounts null, "" and "abc": none is readable, so no lifetime is known.
      { tenant_slug: TENANT, customer_ref: "cust-unknown", name: "نادية", purchases: [
        buy("2026-01-01T10:00:00Z", null),
        buy("2026-02-01T10:00:00Z", ""),
        buy("2026-03-01T10:00:00Z", "abc"),
      ] },
      // A real zero is a known amount: it renders 0 EGP, not غير متاح.
      { tenant_slug: TENANT, customer_ref: "cust-zero", name: "طارق", purchases: [
        buy("2026-01-01T10:00:00Z", 0),
        buy("2026-02-01T10:00:00Z", 0),
        buy("2026-03-01T10:00:00Z", 0),
      ] },
    ],
  });
  const unknown = report.ranked.find(row => row.customer_ref === "cust-unknown");
  assert.equal(unknown.lifetime_egp, null);
  assert.equal(unknown.lifetime_label, "غير متاح");
  const zero = report.ranked.find(row => row.customer_ref === "cust-zero");
  assert.equal(zero.lifetime_egp, 0);
  assert.match(zero.lifetime_label, /0 EGP/);
});
