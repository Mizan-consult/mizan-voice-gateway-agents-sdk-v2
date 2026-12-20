// Focused verification for the inbox-manager skill module.
//
// Run from this folder:  node --test test.mjs
// (Node 24 strips the TypeScript types; module.ts has no runtime imports.)
//
// One scenario, three things it must prove:
//   1. a bank-detail-change thread lands in "needs you" with NO draft, the
//      sender domain is called out and the voice-verification step is named;
//   2. a payment receipt produces zero drafts;
//   3. tenant isolation holds: tenant B's D1 rows never reach tenant A's
//      triage, a foreign item is rejected by count, and a foreign handoff plan
//      writes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { applyHandoffs, readRequestInbox, triageInbox } from "../src/lib/skills/inbox-manager.ts";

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

test("bank-detail change needs you without a draft, a receipt drafts nothing, tenants stay apart", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE client_queries (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, subject TEXT NOT NULL, message TEXT,
    kind TEXT, status TEXT NOT NULL, created_at TEXT);
    INSERT INTO client_queries(id,tenant_id,subject,message,kind,status,created_at) VALUES
      ('req-a1','tenant-a','استفسار عن خدمة','عايز أعرف السعر والمواعيد','request','open','2026-12-18T10:00:00.000Z'),
      ('req-b1','tenant-b','رسالة سرية للمستأجر الآخر','محتاج أعرف تفاصيل الحساب','request','open','2026-12-18T11:00:00.000Z');`);
  const env = { DB: d1(raw) };

  const requestItems = await readRequestInbox(env, "tenant-a");
  assert.deepEqual(requestItems.map(item => item.id), ["req-a1"], "D1 read is scoped to tenant A");

  const bankThread = {
    id: "msg-bank", tenant_slug: "tenant-a", source: "pasted",
    from: { name: "Nakamura Supply", address: "accounts@nakamura-supply.co" },
    subject: "تحديث بيانات الحساب البنكي",
    text: "بيانات الحساب البنكية اتغيرت. رقم الحساب الجديد IBAN EG380019000500000000263180002. برجاء تحويل المبلغ المستحق النهاردة.",
    received_at: 1766130000,
  };
  const receipt = {
    id: "msg-receipt", tenant_slug: "tenant-a", source: "whatsapp",
    from: { name: "Ferguson", address: "100000000000001" },
    subject: "إيصال دفع",
    text: "تم الدفع بنجاح، شكرًا لدفعك. إيصال رقم 88214.",
    received_at: 1766130600,
  };
  const foreign = {
    id: "msg-foreign", tenant_slug: "tenant-b", source: "telegram",
    from: { name: "Tenant B customer", address: "200000000000002" },
    subject: "رسالة من عميل B",
    text: "محتاج أرد على الرسالة دي",
    received_at: 1766131200,
  };

  const triage = triageInbox({
    tenant_slug: "tenant-a", now: "2026-12-19T09:00:00Z",
    items: [...requestItems, bankThread, receipt, foreign],
  });
  assert.equal(triage.currency, "EGP");
  assert.equal(triage.time_zone, "Africa/Cairo");

  // 1) Bank-detail change: needs you, no draft, domain called out, verify by voice.
  const bank = triage.needs_you.find(entry => entry.item.id === "msg-bank");
  assert.ok(bank, "the bank-detail thread is in needs you");
  assert.ok(bank.security.kinds.includes("bank-detail-change"));
  assert.equal(bank.draftAllowed, false);
  assert.equal(triage.drafts.some(draft => draft.item_id === "msg-bank"), false, "no draft for a bank-detail change");
  assert.equal(bank.domain.domain, "nakamura-supply.co");
  assert.equal(bank.domain.verdict, "unverified");
  assert.match(triage.digest, /nakamura-supply\.co/, "the sender domain appears in the digest");
  assert.match(triage.digest, /اتصل بالرقم المسجل/, "the verification step is named");
  assert.match(triage.speech, /اتصل بالرقم المسجل/, "the spoken summary names it too");

  // 2) A receipt produces zero drafts and no deadline it never stated.
  const receiptItem = triage.receipts.find(entry => entry.item.id === "msg-receipt");
  assert.ok(receiptItem, "the receipt is filed as a receipt");
  assert.equal(receiptItem.deadline, null);
  assert.deepEqual(triage.drafts.filter(draft => draft.item_id === "msg-receipt"), []);

  // 3) Tenant isolation: no tenant B content anywhere in tenant A's result.
  assert.equal(triage.rejected_foreign, 1);
  const all = [...triage.needs_you, ...triage.bills, ...triage.leads, ...triage.receipts, ...triage.fyi];
  assert.ok(all.every(entry => entry.item.tenant_slug === "tenant-a"));
  assert.ok(triage.drafts.every(draft => draft.tenant_slug === "tenant-a"));
  assert.ok(triage.handoffs.every(handoff => handoff.tenant_slug === "tenant-a"));
  assert.doesNotMatch(triage.digest, /رسالة من عميل B|200000000000002|محتاج أرد على الرسالة دي/);

  // A handoff plan that belongs to another tenant is refused before any write.
  let writes = 0;
  const receipts = await applyHandoffs({
    scheduleTask: async () => { writes++; return { ok: true, detail: "written", available: true }; },
    createOpportunity: async () => { writes++; return { ok: true, detail: "written", available: true }; },
  }, "tenant-a", [{
    tenant_slug: "tenant-b", target: "ap", item_id: "msg-foreign", reason: "", next_step: "",
    deadline_iso: null, amount_text: null,
    record: { kind: "task", title: "مراجعة فاتورة", details: "", due_at: null, assignee: "ap" },
  }]);
  assert.equal(writes, 0, "a foreign plan writes nothing");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].ok, false);
  assert.match(receipts[0].detail, /منشأة أخرى/);
});
