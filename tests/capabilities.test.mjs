import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { chromium, expect } from "@playwright/test";
import { importTs } from "./helpers/runtime.mjs";

const sqlite = new DatabaseSync(":memory:");
sqlite.exec("PRAGMA foreign_keys = ON");
function statement(sql, params = []) {
  return {
    bind: (...values) => statement(sql, values),
    async first() {
      const row = sqlite.prepare(sql).get(...params);
      return row ? { ...row } : null;
    },
    async all() { return { results: sqlite.prepare(sql).all(...params) }; },
    async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } }; },
    batchResult() {
      const prepared = sqlite.prepare(sql);
      if (/^\s*SELECT\b/u.test(sql)) return { results: prepared.all(...params) };
      return { results: [], meta: { changes: Number(prepared.run(...params).changes) } };
    },
  };
}
const DB = {
  prepare: statement,
  async batch(statements) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map(item => item.batchResult());
      sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  },
};
const env = {
  DB, AI: {}, PRIMARY_LLM: "fixture", ENVIRONMENT: "development",
  SESSION_SECRET: "fixture-only-session-secret-long-enough",
  TELEGRAM_BOT_TOKEN: "fixture", TELEGRAM_WEBHOOK_SECRET: "fixture_webhook",
  CONTACT_ENC_KEY: Buffer.alloc(32, 9).toString("base64"),
  TENANT_CONFIG: { get: async () => null, delete: async () => {} },
  ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
};
const { default: worker } = await importTs("src/index.ts");
const { createSessionResponse } = await importTs("src/lib/auth.ts");
const { executeTenantBusinessAction } = await importTs("src/lib/conversation-manager/db.ts");
const { saveCallContact } = await importTs("src/lib/private-contact.ts");
const { processBackgroundMessage } = await importTs("src/lib/background.ts");
const users = [
  { id: "operator", email: "operator@example.test", role: "clinic_admin", tenantSlug: "fixture-a" },
  { id: "second", email: "second@example.test", role: "clinic_admin", tenantSlug: "fixture-b" },
  { id: "employee", email: "employee@example.test", role: "employee", tenantSlug: "fixture-a" },
  { id: "platform", email: "platform@example.test", role: "super_admin", tenantSlug: "fixture-a" },
];
const deliveries = [];
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (String(url) === "https://api.telegram.org/botfixture/sendMessage") {
    if (env.rejectDelivery) return new Response(null, { status: 503 });
    deliveries.push(JSON.parse(options.body));
    return Response.json({ ok: true });
  }
  throw new Error("Unexpected provider call in isolated test");
};
globalThis.__mizanGenerate = async options => {
  if (env.rejectModel) throw Error("fixture provider unavailable");
  if (!options.tools) return { text: "محتوى تجريبي لفيسبوك" };
  assert.match(options.system, /verified_runtime/u);
  const last = options.messages?.at(-1)?.content;
  if (last?.includes("بوست")) {
    const result = await options.tools.business_skill.execute({ skill: "social-content-engine", brief: last });
    assert.equal(result.ok, true);
    return { text: result.data };
  }
  if (last?.includes("الاشتراكات")) {
    const result = await options.tools.calls_today.execute({});
    assert.equal(result.data.total_calls, 1);
    return { text: "ابدأ بمتابعة الطلبات وقيس نسبة التحويل للاشتراكات." };
  }
  return { text: "مسودة للمراجعة" };
};
let browser;
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/fixture-operator") {
      res.setHeader("Set-Cookie", await createSessionResponse(users[0], env));
      res.writeHead(302, { Location: "/client" }).end();
      return;
    }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const result = await worker.fetch(new Request("http://127.0.0.1:" + server.address().port + req.url, {
      method: req.method, headers: req.headers,
      ...(["GET", "HEAD"].includes(req.method) ? {} : { body: Buffer.concat(parts) }),
    }), env, { waitUntil() {} });
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(Buffer.from(await result.arrayBuffer()));
  } catch {
    res.writeHead(500).end();
  }
});
try {
  for (const name of ["schema", "migration-001", "migration-002", "migration-004", "migration-005",
    "migration-007", "migration-008", "migration-009", "migration-014"]) sqlite.exec(readFileSync(name + ".sql", "utf8"));
  await DB.prepare("INSERT INTO tenants(id,slug,name) VALUES ('a','fixture-a','نشاط تجريبي'), ('b','fixture-b','نشاط آخر')").run();
  for (const user of users) await DB.prepare("INSERT INTO portal_users (id,tenant_slug,email,password_hash,role) VALUES (?,?,?,?,?)")
    .bind(user.id, user.tenantSlug, user.email, "unused", user.role).run();
  await DB.prepare("INSERT INTO tenant_voice_config (tenant_slug,system_prompt) VALUES ('fixture-a','legacy')").run();
  await DB.prepare("INSERT INTO tenant_knowledge (id,tenant_slug,category,faq_text) VALUES ('k1','fixture-a','pricing','اشتراك تجريبي'),('k2','fixture-a','policies','سياسة تجربة')").run();
  await DB.prepare("INSERT INTO call_sessions (id,tenant_slug,call_status,intent_id,started_at) VALUES ('call-a','fixture-a','active','callback_request',unixepoch()),('call-b','fixture-b','completed','complaint',unixepoch())").run();
  const contact = { name: "عميل تجريبي", phone: "01000000000" };
  await saveCallContact(DB, "fixture-a", "call-a", contact, env.CONTACT_ENC_KEY);
  const action = { db: DB, sessionId: "call-a", tenantSlug: "fixture-a", action: "request_callback",
    slots: { ...contact, topic: "اشتراك" }, idempotencyKey: "callback", contactEncKey: env.CONTACT_ENC_KEY };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await executeTenantBusinessAction(action)).ok, true);
    await processBackgroundMessage({ type: "end_session", tenantSlug: "fixture-a", sessionId: "call-a", outcome: { intentId: "callback_request", intentResolved: true } }, env);
    await processBackgroundMessage({ type: "record_turn", tenantSlug: "fixture-a", sessionId: "call-a", speaker: "agent", firstAudioMs: 500, turnIndex: 2 }, env);
  }
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM client_queries").first()).n, 1);
  assert.equal((await DB.prepare("SELECT total_calls FROM crm_contacts_secure").first()).total_calls, 1);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM voice_audio_measurements").first()).n, 1);
  assert.deepEqual(await DB.prepare("SELECT call_status, intent_resolved FROM call_sessions WHERE id = 'call-a'").first(), { call_status: "completed", intent_resolved: 1 });

  const cookies = await Promise.all(users.map(async user => (await createSessionResponse(user, env)).split(";")[0]));
  const request = (path, body, cookie, extraHeaders = {}) => worker.fetch(new Request("http://localhost" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json", origin: "http://localhost", ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, { waitUntil() {} });
  const telegram = (text, chat = 12345, type = "private", secret = "fixture_webhook") => request("/webhooks/telegram",
    { message: { chat: { id: chat, type }, from: { id: chat }, text } }, null, { "X-Telegram-Bot-Api-Secret-Token": secret });
  const questions = [
    ["أنا بكلمك منين؟", /لوحة التحكم/u, /تيليجرام/u],
    ["إيه المهارات اللي عندك؟", /قاعدة المعرفة/u],
    ["حد كلمك النهارده؟", /1 مكالمة/u],
    ["إيه اللي حصل في آخر مكالمة؟", /طلب اتصال/u],
    ["زوهو متصل ولا لأ؟", /مفيش ربط نشط/u],
    ["إيه اللي ناقص عشان نربطه؟", /OAuth/u],
    ["اعمل لي مسودة بوست لفيسبوك.", /مسودة للمراجعة/u],
    ["مين العملاء اللي محتاجين متابعة؟", /1 طلب/u],
    ["إزاي نقدر نزود الاشتراكات؟", /نسبة التحويل/u],
  ];
  const chat = async (body, cookie = cookies[0]) => (await (await request("/api/client/support", { body }, cookie)).json()).messages.at(-1).body;
  assert.equal((await request("/api/client/support")).status, 401);
  assert.equal((await telegram("أنا بكلمك منين؟", 12345, "private", "wrong")).status, 401);
  assert.equal((await request("/api/admin/telegram/link", { chatId: "12345", slug: "fixture-a", portalUserId: "second" }, cookies[3])).status, 400);
  assert.equal((await request("/api/admin/telegram/link", { chatId: "12345", slug: "fixture-a", portalUserId: "operator" }, cookies[3])).status, 200);
  for (const [question, dashboard, telegramExpected] of questions) {
    assert.match(await chat(question), dashboard, question);
    assert.equal((await telegram(question)).status, 200);
    assert.match(deliveries.at(-1).text, telegramExpected ?? dashboard, question);
  }
  assert.match(await chat("إيه اللي حصل في آخر مكالمة؟", cookies[1]), /شكوى/u);
  assert.match(await chat("مين العملاء اللي محتاجين متابعة؟", cookies[2]), /مصرح/u);
  assert.equal((await request("/api/client/contacts", undefined, cookies[2])).status, 403);
  const countBefore = deliveries.length;
  await telegram("حد كلمك النهارده؟", 12345, "group");
  assert.equal(deliveries.length, countBefore);
  env.rejectDelivery = true;
  const messagesBefore = (await DB.prepare("SELECT COUNT(*) AS n FROM voice_chat_messages WHERE role='mizan'").first()).n;
  await telegram("أنا بكلمك منين؟");
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM voice_chat_messages WHERE role='mizan'").first()).n, messagesBefore);
  env.rejectDelivery = false;
  await DB.prepare("UPDATE portal_users SET role = 'employee' WHERE id = 'operator'").run();
  await telegram("حد كلمك النهارده؟");
  assert.match(deliveries.at(-1).text, /مصرح/u);
  assert.match(await chat("مين العملاء اللي محتاجين متابعة؟"), /مصرح/u);
  await DB.prepare("UPDATE portal_users SET role = 'clinic_admin' WHERE id = 'operator'").run();
  env.rejectModel = true;
  assert.match(await chat("اعمل لي مسودة بوست."), /مش قادر/u);
  env.rejectModel = false;
  await DB.prepare("UPDATE voice_chat_messages SET created_at = unixepoch() - 90000 WHERE conversation_id = ?").bind("owner:operator").run();
  console.log("PASS local dashboard and Telegram routes, nine Arabic requests, scoped reads, revocation, provider failures, and idempotent D1 writes");

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ headless: true, executablePath: process.env.MIZAN_TEST_CHROMIUM || undefined });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport });
    await context.addInitScript(() => localStorage.setItem("mizan_onboarding_done_client", "1"));
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(base + "/fixture-operator");
    await expect(page.locator("#perf-lat")).toHaveText("500 ms", { useInnerText: false });
    await page.locator('[data-page="clients"]').click();
    await expect(page.locator("#clients-list-body")).toContainText("عميل تجريبي");
    await expect(page.locator("#clients-list-body")).not.toContainText(contact.phone);
    await page.getByLabel("بحث العملاء").fill("مش موجود");
    await expect(page.locator("#clients-list-body")).toContainText("لا يوجد عملاء مطابقون");
    await page.getByLabel("بحث العملاء").fill("");
    await page.getByLabel("تصفية العملاء").selectOption("returning");
    await expect(page.locator("#clients-list-body")).toContainText("لا يوجد عملاء مطابقون");
    await page.getByLabel("تصفية العملاء").selectOption("new");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "تصدير سجل العملاء" }).click();
    const csv = await download;
    assert.equal(csv.suggestedFilename(), "mizan-contacts.csv");
    assert.ok(!readFileSync(await csv.path(), "utf8").includes(contact.phone));
    await page.locator('[data-page="knowledge"]').click();
    await expect(page.locator("#kb-count")).toHaveText("2");
    await page.getByLabel("تصنيف المعرفة").selectOption("pricing");
    await expect(page.locator("#knowledge-list")).toContainText("اشتراك تجريبي");
    await expect(page.locator("#knowledge-list")).not.toContainText("سياسة تجربة");
    await page.getByLabel("بحث المعرفة").fill("غير موجود");
    await expect(page.locator("#knowledge-list")).toContainText("لا توجد بنود مطابقة");
    await page.locator('[data-page="settings"]').click();
    await expect(page.getByRole("button", { name: "معاينة الصوت غير متاحة" })).toBeDisabled();
    const customization = "تخصيص اختبار " + viewport.width;
    await page.locator("#customization").fill(customization);
    const saved = page.waitForResponse(response => response.url().endsWith("/api/client/customization") && response.ok());
    await page.getByRole("button", { name: "حفظ إعدادات الصوت والتخصيص" }).click();
    await saved;
    assert.equal((await DB.prepare("SELECT tenant_customization FROM tenant_voice_config WHERE tenant_slug='fixture-a'").first()).tenant_customization, customization);
    await expect(page.getByRole("button", { name: "الإشعارات غير متاحة" })).toBeDisabled();
    await page.getByRole("link", { name: "مساعدك" }).click();
    await expect(page.getByRole("heading", { name: "مساعدك" })).toBeVisible();
    await page.getByLabel("رسالتك").fill("أنا بكلمك منين؟");
    await page.getByRole("button", { name: "ابعت" }).click();
    await expect(page.locator(".sp-msg.mizan").last()).toContainText("لوحة التحكم");
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log("PASS Playwright desktop and mobile for revised customer, knowledge, settings, and support controls");
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  globalThis.fetch = nativeFetch;
  delete globalThis.__mizanGenerate;
  sqlite.close();
}
