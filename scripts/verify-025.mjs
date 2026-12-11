// Focused functional verification for the voice-call-record recovery +
// native business layer (migration 025). Not a release gate — a defect
// harness. Runs the real modules against an in-memory SQLite D1 shim built
// from the repo's own schema + migrations.
// Usage: node scripts/verify-025.mjs
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

// --- Minimal D1 shim over node:sqlite (Node >= 22.5, no extra deps) --------
const { DatabaseSync } = require("node:sqlite");
const sqlite = new DatabaseSync(":memory:");
sqlite.exec("PRAGMA foreign_keys = OFF"); // D1 enforces FKs; shim keeps it simple

function applySql(sql, label = "sql") {
  // node:sqlite exec() runs multi-statement scripts natively. Migrations are
  // written defensively (IF NOT EXISTS); a duplicate-column ALTER aborts its
  // file — tolerate and continue per statement for those, then re-run cleanly.
  try { sqlite.exec(sql); }
  catch (e) {
    if (/duplicate column|already exists/i.test(String(e))) {
      // Fall back to statement-by-statement with tolerance for the re-run case.
      for (const stmt of sql.split(";").map(s => s.trim()).filter(Boolean)) {
        try { sqlite.exec(stmt + ";"); } catch (e2) { if (!/already exists|duplicate column|no such table: main\./i.test(String(e2))) throw e2; }
      }
      return;
    }
    throw new Error(`${label}: ${e.message}`);
  }
}
for (const f of ["schema.sql", ...Array.from({ length: 24 }, (_, i) => `migration-${String(i + 1).padStart(3, "0")}.sql`)]) {
  const p = path.join(root, f);
  if (existsSync(p)) applySql(readFileSync(p, "utf8"));
}

class Prepared {
  constructor(sql) { this.sql = sql; this.params = []; }
  bind(...p) { this.params = p; return this; }
  _run(method) {
    const stmt = sqlite.prepare(this.sql);
    return method === "all" ? stmt.all(...this.params)
      : method === "first" ? (stmt.get(...this.params) ?? null)
      : method === "run" ? stmt.run(...this.params)
      : stmt.run(...this.params);
  }
  async run() { const r = this._run("run"); return { success: true, meta: { changes: r.changes } }; }
  async all() { const rows = this._run("all"); return { results: rows, success: true, meta: {} }; }
  async first() { return this._run("first"); }
  async raw() { return this._run("all"); }
}
const DB = {
  prepare: (sql) => new Prepared(sql),
  async batch(stmts) {
    const out = [];
    sqlite.exec("BEGIN");
    try { for (const s of stmts) out.push(await s.run()); sqlite.exec("COMMIT"); }
    catch (e) { sqlite.exec("ROLLBACK"); throw e; }
    return out;
  },
  async exec(sql) { sqlite.exec(sql); return { success: true }; },
};

// Seed tenants
sqlite.prepare("INSERT INTO tenants (slug,name,status) VALUES ('tenant-a','Tenant A','active'),('tenant-b','Tenant B','active')").run();

// CONTACT_ENC_KEY: 32 random bytes base64
const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const env = { DB, CONTACT_ENC_KEY: KEY };

// --- Load compiled TS modules via esbuild-register style: use tsx if present,
// else transpile on the fly with esbuild from wrangler's deps.
let business, background, manager, dbmod;
async function loadModules() {
  const esbuild = require(path.join(root, "node_modules/esbuild/lib/main.js"));
  const tmp = "/tmp/mizan-verify-bundle.mjs";
  await esbuild.build({
    entryPoints: [path.join(root, "src/lib/business-core.ts")],
    bundle: true, format: "esm", platform: "node", outfile: tmp,
    external: ["node:*"],
    alias: {},
  });
  business = await import(tmp + "?t=" + Date.now());
  const tmp2 = "/tmp/mizan-verify-bg.mjs";
  await esbuild.build({
    entryPoints: [path.join(root, "src/lib/background.ts")],
    bundle: true, format: "esm", platform: "node", outfile: tmp2,
    external: ["node:*"],
  });
  background = await import(tmp2 + "?t=" + Date.now());
  const tmp3 = "/tmp/mizan-verify-mgr.mjs";
  await esbuild.build({
    entryPoints: [path.join(root, "src/lib/conversation-manager/manager.ts")],
    bundle: true, format: "esm", platform: "node", outfile: tmp3,
    external: ["node:*"],
  });
  manager = await import(tmp3 + "?t=" + Date.now());
  const tmp4 = "/tmp/mizan-verify-db.mjs";
  await esbuild.build({
    entryPoints: [path.join(root, "src/lib/conversation-manager/db.ts")],
    bundle: true, format: "esm", platform: "node", outfile: tmp4,
    external: ["node:*"],
  });
  dbmod = await import(tmp4 + "?t=" + Date.now());
}

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  OK  ${name}`); } else { fail++; console.log(`  FAIL ${name} ${extra}`); } };

async function main() {
  await loadModules();
  const phoneA = "01012345678", phoneB = "01112345678";

  console.log("== business-core (post-migration-024 baseline, no 025 yet) ==");
  let r = await business.createOpportunity(env, "tenant-a", { phone: phoneA, title: "Test opp" });
  check("pre-025 createOpportunity reports unavailable, no crash", r.ok === false && r.available === false, JSON.stringify(r));
  r = await business.registerBusinessRequest(env, "tenant-a", { phone: phoneA, subject: "Service inquiry" });
  check("pre-025 registerBusinessRequest still durable (fallback insert)", r.ok === true && !!r.id, JSON.stringify(r));

  console.log("== apply migration 025 ==");
  applySql(readFileSync(path.join(root, "migration-025.sql"), "utf8"));
  check("migration 025 applied", true);

  console.log("== business-core CRUD + tenant isolation ==");
  r = await business.createOpportunity(env, "tenant-a", { phone: phoneA, title: "Opp A", stage: "qualified", valueEgp: 5000 });
  check("createOpportunity durable", r.ok === true && !!r.id, JSON.stringify(r));
  const oppId = r.id;
  const listA = await business.listOpportunities(env, "tenant-a");
  check("listOpportunities sees own row", listA.opportunities.some(o => o.id === oppId));
  const listB = await business.listOpportunities(env, "tenant-b");
  check("tenant B cannot see tenant A opportunity", !listB.opportunities.some(o => o.id === oppId));
  let upd = await business.updateOpportunityStage(env, "tenant-b", oppId, "won");
  check("tenant B cannot move tenant A stage", upd.ok === false);
  upd = await business.updateOpportunityStage(env, "tenant-a", oppId, "won");
  check("tenant A moves own stage", upd.ok === true, JSON.stringify(upd));

  const task = await business.scheduleTask(env, "tenant-a", { phone: phoneA, title: "Call back", dueAt: 9999999999 });
  check("scheduleTask durable", task.ok === true && !!task.id, JSON.stringify(task));
  const tasksB = await business.listTasks(env, "tenant-b");
  check("tenant B sees no A tasks", tasksB.tasks.length === 0);

  const doc = await business.recordDocument(env, "tenant-a", { phone: phoneA, kind: "quotation", title: "Quote v1" });
  check("recordDocument durable", doc.ok === true && !!doc.id, JSON.stringify(doc));

  const cust = await business.ensureBusinessCustomer(env, "tenant-a", phoneA, { source: "test" });
  check("ensureBusinessCustomer available", cust.available === true && !!cust.phone_key);

  const profA = await business.getCustomerProfile(env, "tenant-a", phoneA);
  check("profile contains A opportunity", profA.opportunities.some(o => o.id === oppId));
  check("profile contains A task", profA.tasks.some(t => t.id === task.id));
  const profB = await business.getCustomerProfile(env, "tenant-b", phoneA);
  check("profile B has no A data (phone-scoped + tenant-scoped)", profB.opportunities.length === 0 && profB.requests.length === 0);

  const summary = await business.businessSummary(env, "tenant-a");
  check("summary native layer available", summary.native_layer_available === true);

  console.log("== background: session ensure + turn ordering + no resurrection ==");
  const sess = "sess-test-1";
  sqlite.prepare("INSERT INTO tenants (slug,name,status) VALUES ('tenant-c','Tenant C','active')").run();
  const baseMsg = { type: "record_turn", tenantSlug: "tenant-c", sessionId: sess, speaker: "caller", transcript: "hello one", turnIndex: 1, occurredAt: Math.floor(Date.now() / 1000) };
  await background.processBackgroundMessage({ ...baseMsg }, env);
  let row = sqlite.prepare("SELECT call_status FROM call_sessions WHERE id=?").get(sess);
  check("turn delivery created session row", !!row && row.call_status === "active");
  let turns = sqlite.prepare("SELECT turn_index,speaker,transcript_redacted FROM call_turns WHERE session_id=? ORDER BY turn_index").all(sess);
  check("caller turn stored at index 1", turns.length === 1 && turns[0].turn_index === 1 && turns[0].speaker === "caller");

  await background.processBackgroundMessage({ type: "record_turn", tenantSlug: "tenant-c", sessionId: sess, speaker: "agent", transcript: "reply one", turnIndex: 2, occurredAt: Math.floor(Date.now() / 1000) }, env);
  turns = sqlite.prepare("SELECT turn_index,speaker FROM call_turns WHERE session_id=? ORDER BY turn_index").all(sess);
  check("agent turn at distinct index 2 (no exchange collision)", turns.length === 2 && turns[1].turn_index === 2 && turns[1].speaker === "agent");

  // Same logical turn, different event id (DO-restart collision): first delivery wins.
  await background.processBackgroundMessage({ type: "record_turn", tenantSlug: "tenant-c", sessionId: sess, speaker: "agent", transcript: "DUPLICATE INDEX 2", turnIndex: 2, occurredAt: Math.floor(Date.now() / 1000) }, env);
  const dupCount = sqlite.prepare("SELECT COUNT(*) c FROM call_turns WHERE session_id=? AND turn_index=2").get(sess).c;
  check("duplicate turn_index from new event id rejected", dupCount === 1, `count=${dupCount}`);

  // End the session, then a late/backfilled turn must not resurrect it.
  await background.processBackgroundMessage({ type: "end_session", tenantSlug: "tenant-c", sessionId: sess, occurredAt: Math.floor(Date.now() / 1000) }, env);
  row = sqlite.prepare("SELECT call_status,ended_at FROM call_sessions WHERE id=?").get(sess);
  check("end_session completed the call", row && row.call_status === "completed" && row.ended_at != null);
  await background.processBackgroundMessage({ type: "record_turn", tenantSlug: "tenant-c", sessionId: sess, speaker: "caller", transcript: "late turn", turnIndex: 3, occurredAt: Math.floor(Date.now() / 1000) }, env);
  const lateCount = sqlite.prepare("SELECT COUNT(*) c FROM call_turns WHERE session_id=? AND turn_index=3").get(sess).c;
  check("late turn after end does not resurrect session", lateCount === 0 && sqlite.prepare("SELECT call_status FROM call_sessions WHERE id=?").get(sess).call_status === "completed");

  // Zero-turn call: end_session alone still yields one completed record.
  await background.processBackgroundMessage({ type: "end_session", tenantSlug: "tenant-c", sessionId: "sess-zero", occurredAt: Math.floor(Date.now() / 1000) }, env);
  row = sqlite.prepare("SELECT call_status FROM call_sessions WHERE id='sess-zero'").get();
  check("zero-turn end_session creates completed record", !!row && row.call_status === "completed");

  console.log("== perform_action idempotency (same key replays, new details new record) ==");
  // Seed an active session for tenant-a to exercise executeTenantBusinessAction.
  const sess2 = "sess-action-1";
  sqlite.prepare("INSERT INTO call_sessions (id,tenant_slug,direction,call_status,started_at) VALUES (?,?,?,?,unixepoch())").run(sess2, "tenant-a", "inbound", "active");
  const runAction = (key, slots) => dbmod.executeTenantBusinessAction({
    db: DB, tenantSlug: "tenant-a", sessionId: sess2, action: "record_business_request",
    // Phone/name travel in slots (secure-contact slot values), per contract.
    slots: { name: "Test Caller", phone: phoneA, ...slots }, contactEncKey: KEY, idempotencyKey: key,
  });
  const key1 = `${sess2}:record_business_request:abc123:0`;
  const a1 = await runAction(key1, { topic: "website redesign" });
  check("first action durable ok", a1.ok === true, JSON.stringify(a1));
  const a1r = await runAction(key1, { topic: "website redesign" });
  check("retry same key replays ok", a1r.ok === true, JSON.stringify(a1r));
  const count1 = sqlite.prepare("SELECT COUNT(*) c FROM client_queries WHERE tenant_id='tenant-a' AND session_id=?").get(sess2).c;
  check("retry created no duplicate request row", count1 === 1, `count=${count1}`);
  const linked = sqlite.prepare("SELECT phone_key,session_id,kind FROM client_queries WHERE session_id=?").get(sess2);
  check("request linked phone_key/session/kind", !!linked && !!linked.phone_key && linked.session_id === sess2 && linked.kind === "business_request");

  const key2 = `${sess2}:record_business_request:def456:0`;
  const a2 = await runAction(key2, { topic: "SEO package" });
  const count2 = sqlite.prepare("SELECT COUNT(*) c FROM client_queries WHERE tenant_id='tenant-a' AND session_id=?").get(sess2).c;
  check("second distinct request in same call gets own record", a2.ok === true && count2 === 2, `ok=${a2.ok} count=${count2}`);

  // Manager-level: identical retry after success must hit cache, not re-execute.
  // (executeTool needs a full session; verify via actionCache key derivation by
  // calling executeTool twice with a counting runAction.)
  let execCount = 0;
  const expCtx = { callId: sess2, tenantId: "tenant-a", callerPhone: phoneA, callerType: "customer", caller: { firstName: "T", title: null, gender: "unknown", lastSummary: null, lastCallAt: null, email: null }, business: { name: "A", agentName: "Mizan", agentGender: "male", hours: null, knowledge: null, handoffNumber: null, industry: "general" }, clock: null, direction: "inbound" };
  const intents = manager.DEFAULT_INTENTS ?? [];
  const bizIntent = intents.find(i => i.action === "record_business_request");
  check("record_business_request intent exists", !!bizIntent);
  if (bizIntent && manager.executeTool && manager.newSession) {
    const s = manager.newSession();
    // Drive session into ACTION with every required slot set+confirmed.
    s.intent = bizIntent.id; s.state = "ACTION";
    for (const slot of bizIntent.slots) {
      const v = slot.name === "topic" ? "website redesign" : slot.name === "phone" ? phoneA : slot.name === "name" ? "Test Caller" : "x";
      s.slots[slot.name] = { value: v, confirmed: true, source: "test" };
    }
    const deps = {
      ctx: expCtx, intents,
      runAction: async () => { execCount++; return { ok: true, detail: "saved" }; },
      canTransfer: () => false,
    };
    const o1 = await manager.executeTool(deps, s, "perform_action", { action: "record_business_request" });
    const o2 = await manager.executeTool(deps, s, "perform_action", { action: "record_business_request" });
    // After success the session auto-advances out of ACTION, so a repeat
    // perform_action is stopped by the state guard — crucially runAction
    // must still have executed exactly once (no duplicate durable write).
    check("manager executes action exactly once (retry blocked by state guard)", execCount === 1 && o1?.isError !== true, `exec=${execCount} o1err=${o1?.isError} o2err=${o2?.isError} o2=${JSON.stringify(o2)?.slice(0, 160)}`);
  } else {
    check("manager exports executeTool/newSession", false, Object.keys(manager).join(","));
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error("HARNESS ERROR", e); process.exit(2); });
