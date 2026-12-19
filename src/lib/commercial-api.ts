/**
 * Client for the Mizan Shared Commercial API (Mizan-unified
 * commercial-api.yaml), used server-to-server with a ServiceToken.
 *
 * Only the tenant-scoped read endpoints Voice consumes are wrapped. The
 * responses are validated against the contract shapes before use: a
 * malformed or partial response is treated as unavailable, never trusted.
 * Opaque commercial tenant ids stay server-side; a local Voice slug is never
 * sent as a tenant id.
 */
export interface CommercialEnv {
  MIZAN_ACCOUNT_ORIGIN?: string;
  MIZAN_SERVICE_TOKEN?: string;
}

export interface CommercialMembership { tenant_id: string; role: "owner" | "billing_admin" | "operator" | "reviewer" | "observer" }

export interface CommercialEntitlement {
  schema_version: "1.0";
  tenant_id: string;
  product: "voice" | "os" | "ai_hub";
  plan_id: string;
  revision: number;
  state: "pending" | "active" | "suspended" | "expired" | "revoked";
  valid_from: string;
  valid_until: string | null;
  limits: Record<string, number>;
  features: string[];
}

export interface CommercialUsage {
  product: "voice" | "os" | "ai_hub";
  period_start: string;
  period_end: string;
  units: { voice_seconds?: number; input_tokens?: number; output_tokens?: number; agent_runs?: number };
  balance_minor?: number;
}

export interface CommercialGlassBoxEvent {
  schema_version: "2.0";
  event_id: string;
  tenant_id: string;
  product: "voice" | "ai_hub";
  operation_id: string;
  interaction_id: string | null;
  occurred_at: string;
  category: string;
  state: string;
  outcome_code: string;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const PRODUCTS = new Set(["voice", "os", "ai_hub"]);
const LIMITS = new Set(["voice_seconds", "concurrent_calls", "seats", "workspaces", "agent_runs", "api_keys", "ai_credit_minor"]);
const USAGE_UNITS = new Set(["voice_seconds", "input_tokens", "output_tokens", "agent_runs"]);
const STATES = new Set(["pending", "active", "suspended", "expired", "revoked"]);
const ROLES = new Set(["owner", "billing_admin", "operator", "reviewer", "observer"]);
const TIMEOUT_MS = 10_000;

export type CommercialFetch = typeof fetch;

function baseUrl(env: CommercialEnv): string | null {
  const origin = (env.MIZAN_ACCOUNT_ORIGIN || "").trim().replace(/\/+$/u, "");
  const token = (env.MIZAN_SERVICE_TOKEN || "").trim();
  if (!/^https:\/\/[^/]+/u.test(origin) || !token) return null;
  return origin;
}

/** One authenticated GET of a tenant-scoped commercial endpoint, or null. */
async function commercialGet<T>(
  env: CommercialEnv, path: string, tenantId: string, fetcher: CommercialFetch,
  validate: (body: unknown, tenantId: string) => T | null
): Promise<T | null> {
  const base = baseUrl(env);
  if (!base || !ID.test(tenantId)) return null;
  try {
    const url = new URL(base + path);
    // The contract takes the opaque tenant as a required query parameter.
    url.searchParams.set("tenant_id", tenantId);
    const response = await fetcher(url.toString(), {
      headers: {
        Authorization: `Bearer ${(env.MIZAN_SERVICE_TOKEN || "").trim()}`,
        Accept: "application/json",
        "X-Mizan-Tenant": tenantId,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return validate(await response.json(), tenantId);
  } catch {
    return null;
  }
}

function pageItems(body: unknown): unknown[] | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const keys = Object.keys(b);
  if (keys.some(k => k !== "items" && k !== "next_cursor")) return null;
  if (!Array.isArray(b.items)) return null;
  if (b.next_cursor !== undefined && b.next_cursor !== null && typeof b.next_cursor !== "string") return null;
  return b.items;
}

function isEntitlement(value: unknown, tenantId: string): value is CommercialEntitlement {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return e.schema_version === "1.0" && e.tenant_id === tenantId && typeof e.product === "string" && PRODUCTS.has(e.product) &&
    typeof e.plan_id === "string" && ID.test(e.plan_id) && Number.isSafeInteger(e.revision) && (e.revision as number) >= 1 &&
    typeof e.state === "string" && STATES.has(e.state) && typeof e.valid_from === "string" &&
    (e.valid_until === null || typeof e.valid_until === "string") &&
    !!e.limits && typeof e.limits === "object" && !Array.isArray(e.limits) &&
    Object.entries(e.limits as Record<string, unknown>).every(([k, v]) => LIMITS.has(k) && Number.isSafeInteger(v) && (v as number) >= 0) &&
    Array.isArray(e.features) && e.features.every(f => typeof f === "string" && ID.test(f)) &&
    new Set(e.features).size === e.features.length;
}

function isUsage(value: unknown): value is CommercialUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const u = value as Record<string, unknown>;
  const units = u.units as Record<string, unknown> | undefined;
  return typeof u.product === "string" && PRODUCTS.has(u.product) && typeof u.period_start === "string" &&
    typeof u.period_end === "string" && !!units && typeof units === "object" &&
    Object.entries(units).every(([k, v]) => USAGE_UNITS.has(k) && Number.isSafeInteger(v) && (v as number) >= 0) &&
    (u.balance_minor === undefined || (Number.isSafeInteger(u.balance_minor) && (u.balance_minor as number) >= 0));
}

function isGlassboxEvent(value: unknown, tenantId: string): value is CommercialGlassBoxEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  return g.schema_version === "2.0" && typeof g.event_id === "string" && ID.test(g.event_id) &&
    g.tenant_id === tenantId && (g.product === "voice" || g.product === "ai_hub") &&
    typeof g.operation_id === "string" && ID.test(g.operation_id) &&
    (g.interaction_id === null || (typeof g.interaction_id === "string" && ID.test(g.interaction_id))) &&
    typeof g.occurred_at === "string" && typeof g.category === "string" &&
    typeof g.state === "string" && typeof g.outcome_code === "string";
}

/** GET /entitlements - entitlement snapshots for one tenant. */
export function listEntitlements(env: CommercialEnv, tenantId: string, fetcher: CommercialFetch = fetch) {
  return commercialGet(env, "/v1/entitlements", tenantId, fetcher, (body, id) => {
    const items = pageItems(body);
    if (!items || !items.every(item => isEntitlement(item, id))) return null;
    return items as CommercialEntitlement[];
  });
}

/** GET /usage - product-owned usage projections (the billing ledger stays authoritative). */
export function listUsage(env: CommercialEnv, tenantId: string, fetcher: CommercialFetch = fetch) {
  return commercialGet(env, "/v1/usage", tenantId, fetcher, (body, _id) => {
    const items = pageItems(body);
    if (!items || !items.every(isUsage)) return null;
    return items.filter(isUsage);
  });
}

/** GET /glassbox/events - tenant-scoped sanitized operational activity. */
export function listGlassBoxEvents(env: CommercialEnv, tenantId: string, fetcher: CommercialFetch = fetch) {
  return commercialGet(env, "/v1/glassbox/events", tenantId, fetcher, (body, id) => {
    const items = pageItems(body);
    if (!items || !items.every(item => isGlassboxEvent(item, id))) return null;
    return items as CommercialGlassBoxEvent[];
  });
}
