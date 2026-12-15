/**
 * Reusable tenant provisioning for the existing Mizan platform.
 *
 * This is not a new application or runtime. It writes the same rows the admin
 * tenant API writes (tenants, tenant_voice_config, tenant_knowledge) and never
 * touches Mizan's global identity or another tenant's rows. It is idempotent:
 * a rerun creates nothing twice and preserves owner edits.
 *
 * Only knowledge entries with status "verified" are imported. Entries marked
 * "pending_owner_confirmation" stay in the profile file so the assistant can
 * never state them as facts.
 */
export const TENANT_PROFILE_CONTRACT = "mizan.tenant-profile.v1" as const;
export const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const KNOWLEDGE_ID = /^[a-z0-9][a-z0-9_-]{1,60}$/u;
const CATEGORY = /^[a-zA-Z0-9 _-]{1,50}$/u;
const THEME = /^#[0-9a-f]{6}$/iu;

export class TenantProfileError extends Error {}

export interface TenantKnowledgeEntry {
  id: string;
  category: string;
  status: "verified" | "pending_owner_confirmation";
  text: string;
  sources: string[];
}

export interface TenantProfile {
  contract: typeof TENANT_PROFILE_CONTRACT;
  slug: string;
  name: string;
  industry: string;
  status: "active" | "trial";
  plan_tier: string;
  max_concurrent_sessions: number;
  theme_color: string;
  domain: string | null;
  logo_url: string | null;
  locale: { default: "ar-EG"; supported: string[] };
  knowledge: TenantKnowledgeEntry[];
  pending_owner_confirmation: { field: string; reason: string }[];
}

const text = (value: unknown, max: number, min = 1): string | null => {
  const result = typeof value === "string" ? value.trim() : "";
  return result.length >= min && result.length <= max ? result : null;
};

export function parseTenantProfile(raw: unknown): TenantProfile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TenantProfileError("Profile must be an object");
  const input = raw as Record<string, unknown>;
  if (input.contract !== TENANT_PROFILE_CONTRACT) throw new TenantProfileError("Unsupported profile contract");
  if (typeof input.slug !== "string" || !TENANT_SLUG.test(input.slug)) throw new TenantProfileError("Invalid tenant slug");
  const name = text(input.name, 120, 2);
  if (!name) throw new TenantProfileError("Invalid tenant name");
  const industry = text(input.industry, 64) ?? "general";
  const status = input.status === "trial" ? "trial" : "active";
  const planTier = text(input.plan_tier, 40) ?? "pilot_14d";
  if (!/^[a-z0-9_]{2,40}$/u.test(planTier)) throw new TenantProfileError("Invalid plan tier");
  const sessions = Number(input.max_concurrent_sessions ?? 1);
  if (!Number.isInteger(sessions) || sessions < 1 || sessions > 100) throw new TenantProfileError("Invalid concurrency");
  const themeColor = typeof input.theme_color === "string" && THEME.test(input.theme_color) ? input.theme_color : "#1BA6B8";
  const domain = input.domain === null || input.domain === undefined ? null : text(input.domain, 253);
  if (input.domain !== undefined && input.domain !== null && !domain) throw new TenantProfileError("Invalid domain");
  const logoUrl = input.logo_url === null || input.logo_url === undefined ? null : text(input.logo_url, 500);
  if (input.logo_url && !logoUrl) throw new TenantProfileError("Invalid logo url");
  const localeInput = (input.locale ?? {}) as Record<string, unknown>;
  if (localeInput.default !== undefined && localeInput.default !== "ar-EG") throw new TenantProfileError("Default locale must be ar-EG");
  const supported = Array.isArray(localeInput.supported) && localeInput.supported.length
    ? [...new Set(localeInput.supported.filter((value): value is string => typeof value === "string" && value.length <= 16))]
    : ["ar-EG", "en"];
  if (!supported.includes("ar-EG")) throw new TenantProfileError("ar-EG must be supported");

  const knowledgeInput = Array.isArray(input.knowledge) ? input.knowledge : [];
  if (knowledgeInput.length > 500) throw new TenantProfileError("Too many knowledge entries");
  const ids = new Set<string>();
  const knowledge: TenantKnowledgeEntry[] = knowledgeInput.map((entry, index) => {
    if (!entry || typeof entry !== "object") throw new TenantProfileError(`Invalid knowledge entry ${index}`);
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || !KNOWLEDGE_ID.test(item.id) || ids.has(item.id)) throw new TenantProfileError(`Invalid or duplicate knowledge id ${index}`);
    ids.add(item.id);
    if (typeof item.category !== "string" || !CATEGORY.test(item.category)) throw new TenantProfileError(`Invalid category for ${item.id}`);
    const body = text(item.text, 10_000);
    if (!body) throw new TenantProfileError(`Invalid text for ${item.id}`);
    const statusValue = item.status === "verified" ? "verified" : item.status === "pending_owner_confirmation" ? "pending_owner_confirmation" : null;
    if (!statusValue) throw new TenantProfileError(`Invalid status for ${item.id}`);
    const sources = Array.isArray(item.sources)
      ? item.sources.filter((source): source is string => typeof source === "string" && source.trim().length > 0 && source.length <= 500).map(source => source.trim())
      : [];
    if (statusValue === "verified" && !sources.length) throw new TenantProfileError(`Verified knowledge ${item.id} needs a source`);
    return { id: item.id, category: item.category, status: statusValue, text: body, sources };
  });

  const pendingInput = Array.isArray(input.pending_owner_confirmation) ? input.pending_owner_confirmation : [];
  const pending = pendingInput.map((item, index) => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const field = text(entry.field, 80);
    const reason = text(entry.reason, 500);
    if (!field || !reason) throw new TenantProfileError(`Invalid pending item ${index}`);
    return { field, reason };
  });
  return {
    contract: TENANT_PROFILE_CONTRACT, slug: input.slug, name, industry, status, plan_tier: planTier,
    max_concurrent_sessions: sessions, theme_color: themeColor, domain, logo_url: logoUrl,
    locale: { default: "ar-EG", supported }, knowledge, pending_owner_confirmation: pending,
  };
}

export interface SqlStatement { sql: string; args: (string | number | null)[] }

export const tenantRowId = (slug: string) => `c_${slug}`;
export const knowledgeRowId = (slug: string, entryId: string) => `kc-${slug}-${entryId}`;

/**
 * The exact statements this provisioning performs. Shared by the D1 path and
 * the CLI so there is one source of truth. Existing tenants are updated only
 * in non-destructive fields; existing voice config and knowledge are kept.
 */
export function provisionTenantStatements(profile: TenantProfile): SqlStatement[] {
  const statements: SqlStatement[] = [
    {
      sql: `INSERT INTO tenants (id, slug, name, industry, domain, status, plan_tier, max_concurrent_sessions, theme_color, logo_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET name = excluded.name, industry = excluded.industry, updated_at = unixepoch()`,
      args: [tenantRowId(profile.slug), profile.slug, profile.name, profile.industry, profile.domain,
        profile.status, profile.plan_tier, profile.max_concurrent_sessions, profile.theme_color, profile.logo_url],
    },
    {
      // Legacy compatibility row only: an empty prompt means no tenant prompt
      // override. Mizan's identity stays in code.
      sql: `INSERT INTO tenant_voice_config (tenant_slug, system_prompt, tenant_customization)
        VALUES (?, '', '') ON CONFLICT(tenant_slug) DO NOTHING`,
      args: [profile.slug],
    },
  ];
  for (const entry of profile.knowledge) {
    if (entry.status !== "verified") continue;
    statements.push({
      sql: `INSERT OR IGNORE INTO tenant_knowledge (id, tenant_slug, category, faq_text, updated_at)
        VALUES (?, ?, ?, ?, unixepoch())`,
      args: [knowledgeRowId(profile.slug, entry.id), profile.slug, entry.category, entry.text],
    });
  }
  return statements;
}

/** SQL text for environments that only accept a script (Wrangler D1 execute). */
export function sqlLiteral(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return "'" + value.replace(/'/gu, "''") + "'";
}

export function statementsToSql(statements: SqlStatement[]): string {
  return statements.map(statement => {
    const parts = statement.sql.split("?");
    if (parts.length - 1 !== statement.args.length) throw new Error("Statement placeholder mismatch");
    return parts.reduce((sql, part, index) => sql + part + (index < statement.args.length ? sqlLiteral(statement.args[index]) : ""), "");
  }).join(";\n") + ";\n";
}

export interface ProvisionReport {
  tenant_scope: string;
  tenant_id: string;
  tenant: "created" | "existing";
  voice_config: "created" | "existing";
  knowledge: { verified: number; imported: number; existing: number; drifted: number; pending: number };
  pending_owner_confirmation: string[];
}

/**
 * Apply the profile to D1 and report exactly what changed. A rerun imports
 * nothing; a knowledge row whose text an owner edited is reported as drifted
 * and left untouched.
 */
export async function provisionTenant(db: D1Database, profile: TenantProfile): Promise<ProvisionReport> {
  const tenantBefore = await db.prepare("SELECT 1 AS ok FROM tenants WHERE slug = ?").bind(profile.slug).first<{ ok: number }>();
  const voiceBefore = await db.prepare("SELECT 1 AS ok FROM tenant_voice_config WHERE tenant_slug = ?").bind(profile.slug).first<{ ok: number }>();
  const knowledgeBefore = new Map<string, string>();
  try {
    const rows = await db.prepare("SELECT id, faq_text FROM tenant_knowledge WHERE tenant_slug = ?").bind(profile.slug).all<{ id: string; faq_text: string }>();
    for (const row of rows.results) knowledgeBefore.set(row.id, row.faq_text);
  } catch { /* Pre-migration database: the statements below create what they can. */ }

  for (const statement of provisionTenantStatements(profile)) {
    await db.prepare(statement.sql).bind(...statement.args).run();
  }

  const verified = profile.knowledge.filter(entry => entry.status === "verified");
  let imported = 0, existing = 0, drifted = 0;
  for (const entry of verified) {
    const id = knowledgeRowId(profile.slug, entry.id);
    const previous = knowledgeBefore.get(id);
    if (previous === undefined) imported += 1;
    else if (previous === entry.text) existing += 1;
    else drifted += 1;
  }
  const saved = await db.prepare("SELECT COUNT(*) AS n FROM tenant_knowledge WHERE tenant_slug = ? AND id LIKE ?")
    .bind(profile.slug, `kc-${profile.slug}-%`).first<{ n: number }>();
  if ((saved?.n ?? 0) < verified.length) throw new Error("Knowledge import incomplete");
  return {
    tenant_scope: profile.slug,
    tenant_id: tenantRowId(profile.slug),
    tenant: tenantBefore ? "existing" : "created",
    voice_config: voiceBefore ? "existing" : "created",
    knowledge: { verified: verified.length, imported, existing, drifted, pending: profile.knowledge.length - verified.length },
    pending_owner_confirmation: profile.pending_owner_confirmation.map(item => item.field),
  };
}
