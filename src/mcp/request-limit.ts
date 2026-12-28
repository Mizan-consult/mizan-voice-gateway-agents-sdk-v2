import { BoundedWindowLimiter, type WindowLimitDecision } from "../lib/rate-limit";

const HOUR_MS = 60 * 60 * 1000;
const PUBLIC_HOURLY_LIMIT = 60;
const PRIVATE_HOURLY_LIMIT = 300;

// Shared by anonymous /mcp and /mcp/public within one isolate. Private request
// quotas use a separate limiter keyed by workspace slug, never by IP.
const publicRequests = new BoundedWindowLimiter(PUBLIC_HOURLY_LIMIT, HOUR_MS, 10_000);
const privateRequests = new BoundedWindowLimiter(PRIVATE_HOURLY_LIMIT, HOUR_MS, 1_000);

const allowed = (): WindowLimitDecision => ({ allowed: true, remaining: 1, retryAfterSeconds: 0 });

async function publicClientKey(request: Request): Promise<string> {
  const ip = (request.headers.get("CF-Connecting-IP") ?? "unknown").trim().slice(0, 128) || "unknown";
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("mizan-public-mcp-ip:" + ip));
    const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    return "ip-sha256:" + hex;
  } catch {
    return "ip-sha256:unavailable";
  }
}

/** Shared request budget for anonymous public MCP discovery and tool calls. */
export async function consumePublicMcpRequest(request: Request): Promise<WindowLimitDecision> {
  if (request.method === "OPTIONS") return allowed();
  return publicRequests.consume(await publicClientKey(request));
}

/** Separate per-workspace request budget for authenticated private MCP calls. */
export function consumePrivateMcpRequest(tenantSlug: string): WindowLimitDecision {
  return privateRequests.consume(tenantSlug);
}

/** Test-only reset for deterministic limiter tests. */
export function resetMcpRequestLimitsForTests(): void {
  publicRequests.clear();
  privateRequests.clear();
}
