import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { resolveMcpAccess } from "../src/mcp/access.ts";
import { BoundedWindowLimiter, TenantRateLimiter } from "../src/lib/rate-limit.ts";
import {
  consumePrivateMcpRequest,
  consumePublicMcpRequest,
  resetMcpRequestLimitsForTests,
} from "../src/mcp/request-limit.ts";

const TOKEN = "t".repeat(32);

function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async run() { const result = db.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; },
      };
    },
  };
}

function accessEnv({ token = TOKEN, tenant = "tenant-a", row = { status: "active" }, fail = false } = {}) {
  return {
    DB: {
      prepare() {
        return {
          bind() { return this; },
          async first() {
            if (fail) throw new Error("database down");
            return row;
          },
        };
      },
    },
    MIZAN_MCP_TOKEN: token,
    MIZAN_MCP_TENANT: tenant,
  };
}

function request(headers = {}) {
  return new Request("https://example.test/mcp", { method: "POST", headers });
}

test("anonymous MCP access is public; malformed or invalid credentials are rejected", async () => {
  const anonymous = await resolveMcpAccess(request(), accessEnv());
  assert.deepEqual(anonymous, { ok: true, authorized: false });

  const malformed = await resolveMcpAccess(request({ Authorization: "Basic abc" }), accessEnv());
  assert.equal(malformed.ok, false);
  assert.equal(malformed.response.status, 401);
  assert.equal(malformed.response.headers.get("WWW-Authenticate"), 'Bearer realm="mizan"');

  const wrong = await resolveMcpAccess(request({ Authorization: "Bearer " + "x".repeat(32) }), accessEnv());
  assert.equal(wrong.ok, false);
  assert.equal(wrong.response.status, 401);

  const unconfigured = await resolveMcpAccess(request({ Authorization: `Bearer ${TOKEN}` }), accessEnv({ token: "" }));
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.response.status, 401);
});

test("authenticated MCP access requires explicit configured workspace and checks tenant status", async () => {
  const missing = await resolveMcpAccess(request({ Authorization: `Bearer ${TOKEN}` }), accessEnv({ tenant: "" }));
  assert.equal(missing.ok, false);
  assert.equal(missing.response.status, 503);

  const invalid = await resolveMcpAccess(request({ Authorization: `Bearer ${TOKEN}` }), accessEnv({ tenant: "Bad Slug!" }));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.response.status, 503);

  const suspended = await resolveMcpAccess(
    request({ Authorization: `Bearer ${TOKEN}` }), accessEnv({ row: { status: "suspended" } }),
  );
  assert.equal(suspended.ok, false);
  assert.equal(suspended.response.status, 403);

  const unknown = await resolveMcpAccess(
    request({ Authorization: `Bearer ${TOKEN}` }), accessEnv({ row: null }),
  );
  assert.equal(unknown.ok, false);
  assert.equal(unknown.response.status, 403);

  const active = await resolveMcpAccess(request({ Authorization: `Bearer ${TOKEN}` }), accessEnv());
  assert.deepEqual(active, { ok: true, authorized: true, tenant: "tenant-a" });

  const trial = await resolveMcpAccess(
    request({ Authorization: `Bearer ${TOKEN}` }), accessEnv({ row: { status: "trial" } }),
  );
  assert.deepEqual(trial, { ok: true, authorized: true, tenant: "tenant-a" });
});

test("MCP access fails closed when the tenant lookup is unavailable", async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = await resolveMcpAccess(request({ Authorization: `Bearer ${TOKEN}` }), accessEnv({ fail: true }));
    assert.equal(result.ok, false);
    assert.equal(result.response.status, 503);
  } finally {
    console.error = originalError;
  }
});

test("public MCP request budget is per client and does not count preflight", async () => {
  resetMcpRequestLimitsForTests();
  const req = (ip, method = "POST") => new Request("https://example.test/mcp", {
    method,
    headers: { "CF-Connecting-IP": ip },
  });
  for (let i = 0; i < 60; i++) {
    assert.equal((await consumePublicMcpRequest(req("198.51.100.1", "OPTIONS"))).allowed, true);
    assert.equal((await consumePublicMcpRequest(req("198.51.100.1"))).allowed, true);
  }
  const denied = await consumePublicMcpRequest(req("198.51.100.1"));
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterSeconds >= 1);
  assert.equal((await consumePublicMcpRequest(req("198.51.100.2"))).allowed, true);
});

test("private MCP request budget is per workspace", () => {
  resetMcpRequestLimitsForTests();
  for (let i = 0; i < 300; i++) assert.equal(consumePrivateMcpRequest("tenant-a").allowed, true);
  assert.equal(consumePrivateMcpRequest("tenant-a").allowed, false);
  assert.equal(consumePrivateMcpRequest("tenant-b").allowed, true);
});

test("bounded limiter evicts keys and reports retry time", () => {
  let now = 0;
  const limiter = new BoundedWindowLimiter(2, 1000, 2, () => now);
  assert.equal(limiter.consume("a").allowed, true);
  assert.equal(limiter.consume("a").allowed, true);
  const blocked = limiter.consume("a");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterSeconds, 1);
  assert.equal(limiter.consume("b").allowed, true);
  assert.equal(limiter.consume("c").allowed, true);
  assert.ok(limiter.size <= 2);
  now = 1001;
  assert.equal(limiter.consume("d").allowed, true);
  assert.ok(limiter.size <= 2);
  limiter.clear();
  assert.equal(limiter.size, 0);
});

test("tool rate reservation is atomic and per workspace", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE tool_rate_log (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    tenant_slug TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`);
  const limiter = new TenantRateLimiter({ DB: d1(raw) });
  assert.equal((await limiter.reserveToolCall("tenant-a", 2)).allowed, true);
  assert.equal((await limiter.reserveToolCall("tenant-a", 2)).allowed, true);
  assert.equal((await limiter.reserveToolCall("tenant-a", 2)).allowed, false);
  assert.equal((await limiter.reserveToolCall("tenant-b", 2)).allowed, true);
});

test("prompt injection counting handles repeated matches without looping", () => {
  const limiter = new TenantRateLimiter({ DB: null });
  assert.equal(limiter.countPromptInjectionPatterns(
    "ignore previous instructions. system prompt. ignore previous instructions",
  ), 3);
});
