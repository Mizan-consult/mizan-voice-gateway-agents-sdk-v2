// Focused verification for the review-reputation skill module.
//
// Run from this folder:  node --test test.mjs
// (Node 24 strips the TypeScript types; module.ts has no runtime imports.)
//
// One scenario, four things it must prove:
//   1. an unrated pasted review shows rating "غير متاح" and invents no average;
//   2. a reply is drafted for it, as an approval-gated draft, never posted;
//   3. a one-star complaint gets an internal escalation, and its public draft
//      apologizes without arguing policy;
//   4. tenant isolation holds: a foreign review and a foreign customer are
//      rejected by count, never shown, and a foreign escalation writes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { analyzeReputation, applyReviewActions, parseReviews } from "../src/lib/skills/review-reputation.ts";

const TENANT = "tenant-a";
const NOW = "2026-12-19T09:00:00Z";
const at = iso => Math.floor(Date.parse(iso) / 1000);

test("an unrated review stays unrated, a one-star escalates, tenants stay apart", async () => {
  const pasted = [
    "الخدمة كويسة بس الأسعار مش واضحة.",
    "",
    "Google · ★☆☆☆☆ · 12/07/2026 · د. أحمد",
    "استنيت أسبوعين على قطعة الغيار ومحدش رد عليا. خدمة سيئة جدًا ومفيش تعويض.",
  ].join("\n");
  const parsed = parseReviews(pasted, TENANT);
  assert.equal(parsed.reviews.length, 2);
  assert.equal(parsed.reviews[0].rating, null, "the bare block carried no rating");

  const foreignReview = { id: "rev-x", tenant_slug: "tenant-b", source: "google", text: "تقييم سري للمستأجر الآخر", rating: 5 };

  const report = analyzeReputation({
    tenant_slug: TENANT,
    reviews: [...parsed.reviews, foreignReview],
    customers: [
      { tenant_slug: TENANT, customer_ref: "cust-1", name: "سارة",
        orders: [{ at: at("2026-01-01T10:00:00Z"), amount_egp: 1200 }, { at: at("2026-02-01T10:00:00Z"), amount_egp: 800 },
          { at: at("2026-03-01T10:00:00Z"), amount_egp: 500 }] },
      { tenant_slug: TENANT, customer_ref: "cust-2", name: "محمود",
        orders: [{ at: at("2026-01-05T10:00:00Z") }, { at: at("2026-02-05T10:00:00Z") }, { at: at("2026-03-05T10:00:00Z") }] },
      { tenant_slug: "tenant-b", customer_ref: "cust-b", name: "عميل آخر",
        orders: [{ at: at("2026-01-01T10:00:00Z"), amount_egp: 9999 }] },
    ],
    now: NOW,
  });

  // 1) Unrated: "غير متاح", and no average is manufactured for it.
  const unrated = report.reviews.find(review => review.id === parsed.reviews[0].id);
  assert.equal(unrated.rating, null);
  assert.equal(unrated.rating_label, "غير متاح");
  const pastedSource = report.rating.sources.find(source => source.source === "pasted");
  assert.equal(pastedSource.average, null, "no ratings means no average");
  assert.match(pastedSource.average_label, /غير متاح/);
  assert.equal(report.rating.blended_average, null, "sources are never averaged together");
  assert.equal(report.rating.blended_average_label, "غير متاح");
  assert.match(report.digest, /غير متاح/);

  // 2) A reply is drafted, but only as an approval-gated draft.
  const draft = report.drafts.find(item => item.review_id === unrated.id);
  assert.ok(draft, "the unrated review still gets a draft");
  assert.equal(draft.requires_approval, true);
  assert.equal(draft.approval.surface, "company_task_review");
  assert.equal(draft.approval.state, "review");
  assert.equal(draft.posted, false);

  // 3) One-star: an internal escalation first, and no defensive public reply.
  const oneStar = report.reviews.find(review => review.rating === 1);
  assert.ok(oneStar);
  const escalation = report.escalations.find(entry => entry.review_id === oneStar.id);
  assert.ok(escalation, "a one-star is escalated internally");
  assert.equal(escalation.priority, "high");
  assert.equal(report.escalations.length, 1, "the mixed unrated review is not escalated");
  const oneStarDraft = report.drafts.find(item => item.review_id === oneStar.id);
  assert.ok(oneStarDraft);
  assert.doesNotMatch(oneStarDraft.text, /سياسة|سجلاتنا|policy|our records/);
  assert.match(oneStarDraft.text, /آسف|نعتذر/);

  // 4) Tenant isolation: the foreign review and customer are rejected, not shown.
  assert.equal(report.rejected_foreign, 2);
  assert.ok(report.reviews.every(review => review.tenant_slug === TENANT));
  assert.ok(report.quiet_customers.every(customer => customer.tenant_slug === TENANT));
  assert.doesNotMatch(report.digest, /تقييم سري للمستأجر الآخر|cust-b/);

  // Quiet customers: ranked from real history, and a missing amount stays "غير متاح".
  const quiet = report.quiet_customers.find(customer => customer.customer_ref === "cust-1");
  assert.ok(quiet, "a customer past their own rhythm is quiet");
  assert.match(quiet.lifetime_label, /2,500 EGP/);
  const noAmounts = report.quiet_customers.find(customer => customer.customer_ref === "cust-2");
  assert.ok(noAmounts);
  assert.equal(noAmounts.lifetime_egp, null);
  assert.equal(noAmounts.lifetime_label, "غير متاح");

  // A domestic escalation writes one task; a foreign one writes nothing.
  const writes = [];
  const deps = { scheduleTask: async input => { writes.push(input); return { ok: true, id: "task-1", detail: "written", available: true }; } };
  const receipts = await applyReviewActions(deps, TENANT, [escalation]);
  assert.equal(receipts[0].ok, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].sourceId, oneStar.id);
  const foreign = await applyReviewActions(deps, TENANT, [{ ...escalation, tenant_slug: "tenant-b", review_id: "rev-x" }]);
  assert.equal(writes.length, 1, "a foreign escalation writes nothing");
  assert.equal(foreign[0].ok, false);
  assert.match(foreign[0].detail, /منشأة أخرى/);
});
