import { redactPII } from "../lib/crypto";
import { timingSafeEqual } from "../lib/secure-compare";

export interface McpAccessEnv {
  DB: D1Database;
  MIZAN_MCP_TOKEN?: string;
  MIZAN_MCP_TENANT?: string;
}

export type McpAccess =
  | { ok: true; authorized: false }
  | { ok: true; authorized: true; tenant: string }
  | { ok: false; response: Response };

const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const UNAUTHORIZED: Record<string, string> = { "WWW-Authenticate": 'Bearer realm="mizan"' };

export function jsonError(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

export async function resolveMcpAccess(request: Request, env: McpAccessEnv): Promise<McpAccess> {
  const header = request.headers.get("Authorization");
  let supplied: string | null = null;
  if (header !== null) {
    const match = /^Bearer\s+(\S+)$/iu.exec(header.trim());
    if (!match) return { ok: false, response: jsonError(401, "Unauthorized", UNAUTHORIZED) };
    supplied = match[1];
  }

  if (supplied === null) return { ok: true, authorized: false };

  const expected = env.MIZAN_MCP_TOKEN ?? "";
  if (expected.length < 32 || !timingSafeEqual(supplied, expected)) {
    return { ok: false, response: jsonError(401, "Unauthorized", UNAUTHORIZED) };
  }

  const tenant = (env.MIZAN_MCP_TENANT ?? "").trim();
  if (!TENANT_SLUG.test(tenant)) {
    return { ok: false, response: jsonError(503, "MCP workspace is not configured") };
  }

  try {
    const row = await env.DB.prepare("SELECT status FROM tenants WHERE slug = ?")
      .bind(tenant)
      .first<{ status: string }>();
    if (!row || row.status === "suspended") {
      return { ok: false, response: jsonError(403, "MCP workspace is not available") };
    }
  } catch (error) {
    console.error("mizan_mcp_access_failed", {
      name: error instanceof Error ? error.name : "unknown",
      message: error instanceof Error ? redactPII(error.message).slice(0, 200) : "unknown",
    });
    return { ok: false, response: jsonError(503, "MCP workspace is unavailable") };
  }

  return { ok: true, authorized: true, tenant };
}
