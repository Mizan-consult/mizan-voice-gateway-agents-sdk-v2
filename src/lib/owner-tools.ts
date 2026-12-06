import { jsonSchema, tool } from "ai";
import { aggregateStats } from "./operations";
import { canUseCapability, type CapabilityEnv } from "./capabilities";
import { businessSkillAvailable, businessSkillLabels, runBusinessSkill } from "./business-skills";
import type { RuntimeContext } from "./runtime-context";
import { VoiceTrace } from "./tracing";

const definitions = {
  calls_today: ["voice", "Call totals and outcomes since midnight Cairo time"],
  latest_call: ["voice", "Most recent call status, detected intent and verified resolution"],
  knowledge_summary: ["knowledge", "Knowledge article counts by category"],
  crm_contacts: ["crm", "Count of secure CRM contacts"],
  followups: ["crm", "Open follow-up references and status"],
  bookings: ["crm", "Booking operation counts by status"],
  integrations: ["integration", "Integration configuration status and setup guidance"],
  business_skill: ["workflow", "Run an existing business report or prepare a draft for review"],
} as const;

function cairoToday(now: Date) {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", numberingSystem: "latn", calendar: "iso8601" }).formatToParts(now);
  const part = (type: string) => parts.find(entry => entry.type === type)?.value;
  const date = `${part("year")}-${part("month")}-${part("day")}`;
  const utc = Date.parse(date + "T00:00:00Z");
  const name = new Intl.DateTimeFormat("en", { timeZone: "Africa/Cairo", timeZoneName: "longOffset" })
    .formatToParts(new Date(utc - 3600000)).find(entry => entry.type === "timeZoneName")?.value;
  const offset = name?.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  const zone = offset ? `${offset[1]}${offset[2].padStart(2, "0")}:${offset[3] ?? "00"}` : "Z";
  return Math.floor(Date.parse(date + "T00:00:00" + zone) / 1000);
}

type ToolName = keyof typeof definitions;
type ToolInput = { skill?: string; brief?: string };

export function ownerTools(env: CapabilityEnv, context: RuntimeContext, trace: VoiceTrace) {
  const { slug } = context;
  const actions = {
    calls_today: () => aggregateStats(env, slug, cairoToday(new Date(context.nowIso)), Math.floor(Date.parse(context.nowIso) / 1000) + 1),
    latest_call: () => env.DB.prepare(`SELECT call_status, started_at, intent_id, intent_resolved, booking_confirmed, handed_off
      FROM call_sessions WHERE tenant_slug = ? ORDER BY started_at DESC, id DESC LIMIT 1`).bind(slug).first(),
    knowledge_summary: async () => (await env.DB.prepare("SELECT category, COUNT(*) AS count FROM tenant_knowledge WHERE tenant_slug = ? GROUP BY category").bind(slug).all()).results,
    crm_contacts: () => env.DB.prepare("SELECT COUNT(*) AS count FROM crm_contacts_secure WHERE tenant_id = ?").bind(slug).first(),
    followups: async () => {
      const [counts, items] = await env.DB.batch([
        env.DB.prepare("SELECT status, COUNT(*) AS count FROM client_queries WHERE tenant_id = ? AND status IN ('open','in_progress') GROUP BY status").bind(slug),
        env.DB.prepare("SELECT id, status FROM client_queries WHERE tenant_id = ? AND status IN ('open','in_progress') ORDER BY updated_at, id LIMIT 12").bind(slug),
      ]);
      return { counts: counts.results, items: items.results };
    },
    bookings: async () => (await env.DB.prepare("SELECT status, COUNT(*) AS count FROM booking_operations WHERE tenant_slug = ? GROUP BY status").bind(slug).all()).results,
    integrations: async () => context.capabilities.filter(cap => ["integration", "crm"].includes(cap.permission)),
    business_skill: async (input: ToolInput) => {
      const skill = input.skill ?? "";
      if (!businessSkillAvailable(env, skill)) throw new Error("Skill unavailable");
      return runBusinessSkill(env, slug, skill, (input.brief ?? "").slice(0, 2000), new Date(context.nowIso));
    },
  };
  const entries = (Object.keys(definitions) as ToolName[]).filter(name => canUseCapability(context.role, definitions[name][0]));
  async function execute(name: ToolName, input: ToolInput) {
    if (!entries.includes(name)) return { ok: false, error: "forbidden" };
    try {
      const data = await trace.step<unknown>("owner-tool-" + name, "tool", () => actions[name](input));
      return { ok: true, data };
    } catch {
      return { ok: false, error: "operation_unavailable" };
    }
  }
  const tools = Object.fromEntries(entries.map(name => [name, tool({
    description: definitions[name][1],
    inputSchema: jsonSchema<ToolInput>({
      type: "object",
      properties: name === "business_skill" ? { skill: { type: "string", enum: Object.keys(businessSkillLabels) }, brief: { type: "string" } } : {},
      required: name === "business_skill" ? ["skill"] : [],
      additionalProperties: false,
    }),
    execute: input => execute(name, input),
  })]));
  return { tools, execute };
}


const routes: Array<[ToolName, RegExp, (data: unknown) => string]> = [
  ["calls_today", /(?:حد كلمك|مكالمات|كام مكالمة|عدد المكالمات).{0,25}(?:النهارده|النهاردة|اليوم)/u, data => {
    const stats = data as { total_calls: number; confirmed_bookings: number; handoffs: number };
    return `النهارده بتوقيت القاهرة اتسجل ${stats.total_calls} مكالمة. الحجوزات المؤكدة ${stats.confirmed_bookings}، والتحويل لبشر ${stats.handoffs}.`;
  }],
  ["latest_call", /[آأا]خر مكالمة/u, data => {
    if (!data) return "لسه مفيش مكالمات مسجلة للنشاط.";
    const row = data as { call_status: string; intent_id: string | null; intent_resolved: number; booking_confirmed: number; handed_off: number; started_at: number };
    const statuses: Record<string, string> = { completed: "انتهت", active: "لسه شغالة", abandoned: "انقطعت" };
    const intents: Record<string, string> = { callback_request: "طلب اتصال", complaint: "شكوى", book_appointment: "طلب موعد", inquiry: "استفسار" };
    const date = new Intl.DateTimeFormat("ar-EG", { timeZone: "Africa/Cairo", dateStyle: "short", timeStyle: "short" }).format(row.started_at * 1000);
    return `آخر مكالمة يوم ${date} بتوقيت القاهرة. الحالة: ${statuses[row.call_status] ?? "غير معروفة"}. الموضوع: ${intents[row.intent_id ?? ""] ?? "غير محدد"}. ${row.intent_resolved === 1 ? row.intent_id === "callback_request" ? "طلب الاتصال اتسجل للمتابعة." : "اتسجل التعامل مع الطلب." : "مفيش حل مؤكد في السجل."}${row.booking_confirmed === 1 ? " وفيه حجز مؤكد." : ""}${row.handed_off === 1 ? " واتسجل تحويل لبشر." : ""}`;
  }],
  ["integrations", /(?:زوهو|zoho).{0,24}(?:متصل|اتصال|ربط|شغال|ناقص)|(?:متصل|اربط|نربط|ربط).{0,24}(?:زوهو|zoho)|(?:ناقص|محتاج).{0,20}(?:نربط|للربط)/iu, data => {
    const capabilities = (data as RuntimeContext["capabilities"]).filter(cap => cap.id.startsWith("zoho_"));
    return capabilities.map(cap => {
      const status = cap.status === "configured" ? "متفعّل في الإعدادات ويحتاج فحص الاتصال" :
        cap.status === "unavailable" ? "مفيش ربط نشط متاح" : "الحالة غير متحققة";
      return cap.label + " — " + status + ". " + cap.setup;
    }).join("\n");
  }],
  ["followups", /(?:مين العملاء|مين محتاج|العملاء.{0,20}متابعة|طلبات المتابعة)/u, data => {
    const followups = data as { counts: { status: string; count: number }[]; items: { id: string; status: string }[] };
    const total = followups.counts.reduce((sum, row) => sum + row.count, 0);
    return total ? `فيه ${total} طلب محتاج متابعة. مراجع أقدم الطلبات: ${followups.items.map(item => item.id).join("، ")}. تفاصيل العميل في صفحة العملاء.` :
      "مفيش طلبات متابعة مفتوحة أو قيد المتابعة.";
  }],
];

export async function answerOperationalQuestion(question: string, tools: ReturnType<typeof ownerTools>) {
  if (/مسودة.{0,24}(?:بوست|منشور)/u.test(question)) {
    if (!Object.hasOwn(tools.tools, "business_skill")) return "إعداد المسودات متاح من حساب مصرح له في لوحة التحكم.";
    const draft = await tools.execute("business_skill", { skill: "social-content-engine", brief: question });
    return draft.ok && typeof draft.data === "string" && draft.data.trim() ?
      `مسودة للمراجعة\n\n${draft.data.trim()}` : null;
  }
  const route = routes.find(([, pattern]) => pattern.test(question));
  if (!route) return null;
  const [name, , format] = route;
  if (!Object.hasOwn(tools.tools, name)) return "بيانات التشغيل دي متاحة من حساب مصرح له في لوحة التحكم.";
  const result = await tools.execute(name, {});
  return result.ok ? format(result.data) : "تعذر التحقق من السجل دلوقتي. جرّب تاني.";
}
