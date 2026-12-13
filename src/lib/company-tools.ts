// ============================================================================
// Tenant-scoped tools for the company fleet
// ============================================================================
// The tenant of a tool call comes from the job record the Worker wrote, never
// from the model's arguments: a prompt injection cannot widen the scope. Every
// query filters by tenant_slug, the same boundary the portal routes use.

import { createRegistry, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

export const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/u;

export interface TenantToolScope {
  DB: D1Database;
  /** The tenant of the running job; null until a job is in flight. */
  tenantSlug: string | null;
}

export interface KnowledgeEntry {
  category: string;
  faq: string;
}

/**
 * Keyword search over one tenant's knowledge base. A malformed tenant throws
 * instead of guessing, and LIKE wildcards in the query are escaped so they
 * match literally.
 */
export async function searchTenantKnowledge(
  db: D1Database,
  tenantSlug: string,
  query: string
): Promise<KnowledgeEntry[]> {
  if (!TENANT_SLUG.test(tenantSlug)) throw new Error("Invalid tenant scope");
  const text = (query || "").trim().slice(0, 200);
  if (!text) return [];
  const pattern = "%" + text.replace(/[\\%_]/gu, (ch) => "\\" + ch) + "%";
  const rows = await db.prepare(
    `SELECT category, faq_text FROM tenant_knowledge
     WHERE tenant_slug = ? AND (faq_text LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')
     ORDER BY updated_at DESC LIMIT 5`
  ).bind(tenantSlug, pattern, pattern).all<{ category: string; faq_text: string }>();
  return rows.results.map((row) => ({ category: row.category, faq: row.faq_text }));
}

const KnowledgeQuery = obj({ query: str() });

export function tenantKnowledgeTool(scope: TenantToolScope): ToolRegistration<typeof KnowledgeQuery> {
  return {
    name: "tenant_knowledge",
    description:
      "Search the knowledge base of the business this task belongs to. Only that business's entries are returned.",
    parameters: KnowledgeQuery,
    // Read-only: Pi may run the call again after an eviction.
    replay: "safe",
    async execute({ query }) {
      if (!scope.tenantSlug) {
        return { output: [{ type: "text", text: "No business is in scope for this task." }] };
      }
      const rows = await searchTenantKnowledge(scope.DB, scope.tenantSlug, query);
      return {
        output: [{ type: "text", text: rows.length ? JSON.stringify(rows) : "No matching knowledge entries." }],
      };
    },
  };
}

/** The Pi extension the company fleet installs: tenant-scoped tools only. */
export function companyTools(scope: TenantToolScope) {
  const registry = createRegistry();
  registry.install({ name: "mizan-company", tools: [tenantKnowledgeTool(scope)] });
  return registry;
}
