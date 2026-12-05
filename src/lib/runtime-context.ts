import { discoverCapabilities, type OwnerRole } from "./capabilities";

export interface ChatActor {
  channel: string;
  sender: string;
  role: OwnerRole;
  conversationId: string;
}

export async function buildRuntimeContext(
  env: Parameters<typeof discoverCapabilities>[0],
  slug: string,
  actor: ChatActor
) {
  const tenant = await env.DB.prepare("SELECT name, industry, status FROM tenants WHERE slug = ?")
    .bind(slug).first<{ name: string; industry: string | null; status: string }>();
  const role = tenant && tenant.status !== "suspended" ? actor.role : "public_customer";
  return {
    ...actor,
    role,
    slug,
    businessName: tenant?.name ?? "النشاط",
    industry: tenant?.industry ?? null,
    status: tenant?.status ?? "unavailable",
    nowIso: new Date().toISOString(),
    capabilities: await discoverCapabilities(env, slug, role, actor.channel),
  };
}

export type RuntimeContext = Awaited<ReturnType<typeof buildRuntimeContext>>;
