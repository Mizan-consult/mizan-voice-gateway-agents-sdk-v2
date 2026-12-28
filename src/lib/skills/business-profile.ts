/**
 * Business profile: the owner's verified business facts, captured once and
 * reused by every skill (the `smb-onboard` idea, in Mizan's own memory).
 *
 * Rules:
 *  - Nothing is written before the owner approves the review task. A run only
 *    proposes: it reads the current profile and renders current vs proposed.
 *  - Approval applies the proposal from the task's own brief. If a stored value
 *    changed in the meantime the write is refused, not silently overwritten;
 *    an explicit `overwrite` is the owner's second decision.
 *  - Every read and write is tenant-scoped, and each written row is re-read
 *    before a receipt is reported.
 *  - A value the owner did not supply is never invented.
 */
export const PROFILE_FIELDS = {
  business: "النشاط",
  industry: "القطاع",
  team_size: "حجم الفريق",
  headaches: "أهم المشاكل",
  tools: "الأدوات المستخدمة",
  cadence: "إيقاع المتابعة",
  country: "الدولة",
  currency: "العملة",
  financial_year_end: "نهاية السنة المالية",
  brand_colors: "ألوان العلامة",
  logo: "الشعار",
  output_preference: "صيغة المخرجات",
} as const;

export type ProfileField = keyof typeof PROFILE_FIELDS;
export const businessProfileLabel = "ملف النشاط";
export const PROFILE_CATEGORY_PREFIX = "profile:";
const BRAND_MANUAL = "brand-style.md";
const TENANT = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const VALUE_LIMIT = 1200;
const BRAND_FIELDS: ProfileField[] = ["brand_colors", "logo"];

interface ProfileEnv { DB: D1Database; }
type Values = Partial<Record<ProfileField, string>>;
type StoredRow = { id: string; tenant_slug: string; faq_text: string };

function tenant(slug: string) {
  if (!TENANT.test(String(slug ?? ""))) throw new Error("invalid_tenant_slug");
}

function fieldOf(key: string): ProfileField | null {
  if (Object.hasOwn(PROFILE_FIELDS, key)) return key as ProfileField;
  const entry = Object.entries(PROFILE_FIELDS).find(([, label]) => label === key.trim());
  return entry ? (entry[0] as ProfileField) : null;
}

function cleanValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, VALUE_LIMIT);
  return trimmed.length ? trimmed : null;
}

export interface ProfileBrief { applyTaskId: string | null; overwrite: boolean; values: Values; }

/** Accepts JSON (fields at the top level or under `profile`) or "label: value" lines. */
export function parseProfileBrief(brief: string): ProfileBrief {
  const values: Values = {};
  let applyTaskId: string | null = null;
  let overwrite = false;
  const text = String(brief ?? "").trim();
  let parsed: unknown = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (typeof record.apply_task_id === "string") applyTaskId = record.apply_task_id;
    overwrite = record.overwrite === true;
    const source = record.profile && typeof record.profile === "object" ? record.profile as Record<string, unknown> : record;
    for (const [key, value] of Object.entries(source)) {
      const field = fieldOf(key);
      const cleaned = cleanValue(value);
      if (field && cleaned) values[field] = cleaned;
    }
    return { applyTaskId, overwrite, values };
  }
  for (const line of text.split(/\r?\n/u)) {
    const match = line.match(/^\s*([^:：]{2,40})[:：]\s*(.+)$/u);
    if (!match) continue;
    const field = fieldOf(match[1]);
    const cleaned = cleanValue(match[2]);
    if (field && cleaned) values[field] = cleaned;
  }
  return { applyTaskId, overwrite, values };
}

export async function readBusinessProfile(env: ProfileEnv, tenantSlug: string): Promise<Values> {
  tenant(tenantSlug);
  const rows = await env.DB.prepare(`SELECT category,faq_text FROM tenant_knowledge
    WHERE tenant_slug=? AND category LIKE '${PROFILE_CATEGORY_PREFIX}%' ORDER BY category`).bind(tenantSlug)
    .all<{ category: string; faq_text: string }>();
  const profile: Values = {};
  for (const row of rows.results) {
    const field = row.category.slice(PROFILE_CATEGORY_PREFIX.length) as ProfileField;
    if (Object.hasOwn(PROFILE_FIELDS, field)) profile[field] = row.faq_text;
  }
  return profile;
}

export interface ProfileProposal { field: ProfileField; label: string; current: string | null; proposed: string; conflict: boolean; }

function renderDocument(tenantSlug: string, proposals: ProfileProposal[], now: Date): string {
  const at = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", dateStyle: "medium", timeStyle: "short" }).format(now);
  const lines = [
    `# ${businessProfileLabel} المقترح`,
    "مساحة العمل: " + tenantSlug + " — " + at + " (Africa/Cairo)",
    "",
    "| الحقل | المسجل | المقترح |",
    "|---|---|---|",
    ...proposals.map(p => `| ${p.label} | ${p.current ?? "غير متاح"} | ${p.proposed} |`),
    "",
  ];
  const conflicts = proposals.filter(p => p.conflict);
  if (conflicts.length) {
    lines.push("## يحتاج تأكيدًا", "هذه القيم مسجلة بالفعل وتختلف عن المقترح. لن تُستبدل إلا إذا أكدت الاستبدال صراحةً:",
      ...conflicts.map(p => `- **${p.label}:** المسجل «${p.current}» والمقترح «${p.proposed}»`), "");
  }
  lines.push("## للاعتماد", "المهمة دي في حالة مراجعة. اعتمادها من البوابة هو اللي بيكتب الملف؛ قبل الاعتماد مفيش أي تغيير.");
  return lines.join("\n");
}

export interface ProfileProposeResult { ok: boolean; detail: string; proposals: ProfileProposal[]; document: string; }

export async function proposeBusinessProfile(env: ProfileEnv, tenantSlug: string, values: Values, now: Date): Promise<ProfileProposeResult> {
  tenant(tenantSlug);
  const entries = Object.entries(values) as [ProfileField, string][];
  if (!entries.length) {
    return { ok: false, detail: "مفيش بيانات مقدمة. اذكر الحقول بصيغة «الحقل: القيمة» أو JSON.", proposals: [], document: "" };
  }
  const current = await readBusinessProfile(env, tenantSlug);
  const proposals: ProfileProposal[] = entries.map(([field, proposed]) => ({
    field, label: PROFILE_FIELDS[field], current: current[field] ?? null, proposed,
    conflict: Boolean(current[field] && current[field] !== proposed),
  }));
  return {
    ok: true,
    detail: `${proposals.length} حقل مقترح؛ ${proposals.filter(p => p.conflict).length} منها تحتاج تأكيد استبدال.`,
    proposals, document: renderDocument(tenantSlug, proposals, now),
  };
}

export interface ProfileApplyResult { ok: boolean; detail: string; applied: ProfileField[]; }

async function readTask(env: ProfileEnv, tenantSlug: string, taskId: string) {
  return env.DB.prepare(`SELECT id,role,state,brief FROM company_tasks WHERE id=? AND tenant_slug=?`)
    .bind(taskId, tenantSlug).first<{ id: string; role: string; state: string; brief: string }>();
}

export async function applyBusinessProfile(env: ProfileEnv, tenantSlug: string, taskId: string): Promise<ProfileApplyResult> {
  tenant(tenantSlug);
  const task = await readTask(env, tenantSlug, taskId);
  if (!task || task.role !== "business-profile") return { ok: false, detail: "المهمة غير موجودة لمساحة العمل دي.", applied: [] };
  if (task.state !== "approved") return { ok: false, detail: "الملف لا يُكتب قبل اعتماد المالك للمهمة.", applied: [] };
  const { values, overwrite } = parseProfileBrief(task.brief);
  const entries = Object.entries(values) as [ProfileField, string][];
  if (!entries.length) return { ok: false, detail: "المهمة لا تحمل قيمًا قابلة للتطبيق.", applied: [] };

  const current = await readBusinessProfile(env, tenantSlug);
  const conflicts = entries.filter(([field, value]) => current[field] && current[field] !== value);
  if (conflicts.length && !overwrite) {
    const conflictList = conflicts.map(([field, value]) => PROFILE_FIELDS[field] + " (المسجل «" + current[field] + "»، المقترح «" + value + "»)" ).join("؛ ");
    return { ok: false, detail: "فيه قيم مسجلة اتغيرت: " + conflictList + ". أعد التجهيز مع overwrite=true لو المالك أكد الاستبدال.", applied: [] };
  }

  const applied: ProfileField[] = [];
  for (const [field, value] of entries) {
    const id = `${PROFILE_CATEGORY_PREFIX}${tenantSlug}:${field}`;
    await env.DB.prepare(`INSERT INTO tenant_knowledge(id,tenant_slug,category,faq_text,updated_at) VALUES(?,?,?,?,unixepoch())
      ON CONFLICT(id) DO UPDATE SET faq_text=excluded.faq_text,updated_at=unixepoch()
      WHERE tenant_knowledge.tenant_slug=excluded.tenant_slug`)
      .bind(id, tenantSlug, PROFILE_CATEGORY_PREFIX + field, value).run();
    const saved = await env.DB.prepare(`SELECT id,tenant_slug,faq_text FROM tenant_knowledge WHERE id=? AND tenant_slug=?`)
      .bind(id, tenantSlug).first<StoredRow>();
    if (!saved || saved.tenant_slug !== tenantSlug || saved.faq_text !== value) {
      return { ok: false, detail: "تعذر التحقق من حفظ الحقل «" + PROFILE_FIELDS[field] + "».", applied };
    }
    applied.push(field);
  }

  const brandChanged = entries.some(([field]) => BRAND_FIELDS.includes(field));
  if (brandChanged) {
    const after = await readBusinessProfile(env, tenantSlug);
    const body = ["# Brand style", "",
      `- Colors: ${after.brand_colors ?? "غير متاح"}`,
      `- Logo: ${after.logo ?? "غير متاح"}`, "",
      "Set by business-profile from the owner's approved profile."].join("\n");
    const latest = await env.DB.prepare(`SELECT revision,body FROM company_manual_versions
      WHERE tenant_slug=? AND name=? ORDER BY revision DESC LIMIT 1`).bind(tenantSlug, BRAND_MANUAL)
      .first<{ revision: number; body: string }>();
    if (!latest || latest.body !== body) {
      await env.DB.prepare(`INSERT INTO company_manual_versions(tenant_slug,name,revision,body,author)
        VALUES(?,?,?,?,?)`).bind(tenantSlug, BRAND_MANUAL, (latest?.revision ?? 0) + 1, body, "business-profile").run();
      const savedManual = await env.DB.prepare(`SELECT body FROM company_manual_versions WHERE tenant_slug=? AND name=? ORDER BY revision DESC LIMIT 1`)
        .bind(tenantSlug, BRAND_MANUAL).first<{ body: string }>();
      if (savedManual?.body !== body) return { ok: false, detail: "تعذر التحقق من حفظ دليل العلامة.", applied };
    }
  }

  return { ok: true, detail: `تم تحديث ملف النشاط: ${applied.length} حقل${brandChanged ? " ودليل العلامة" : ""}.`, applied };
}

/** `brief` is JSON or "label: value" lines; a JSON `apply_task_id` applies an approved task. */
export async function runBusinessProfile(env: ProfileEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  const parsed = parseProfileBrief(brief);
  if (parsed.applyTaskId) {
    const result = await applyBusinessProfile(env, tenantSlug, parsed.applyTaskId);
    return result.detail;
  }
  const proposal = await proposeBusinessProfile(env, tenantSlug, parsed.values, now);
  return proposal.ok ? proposal.document : proposal.detail;
}
