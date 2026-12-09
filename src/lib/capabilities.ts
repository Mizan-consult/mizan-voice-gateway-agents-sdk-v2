import { businessSkillAvailable, businessSkillLabels } from "./business-skills";

export type OwnerRole = "platform_owner" | "tenant_admin" | "employee" | "public_customer";
export type CapabilityStatus = "implemented" | "configured" | "authorized" | "operational" | "unavailable" | "unverified";

export interface CapabilityEnv {
  DB: D1Database;
  CONTACT_ENC_KEY?: string;
  AI?: Ai;
  PRIMARY_LLM?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_VERIFY_TOKEN?: string;
  COMPANY_OPERATIONS?: string;
  WHATSAPP_TENANT?: string;
  WHATSAPP_PHONE_ID?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  META_APP_SECRET?: string;
}

const catalog: Array<[string, string, string, string]> = [
  ["voice_calls", "المكالمات", "voice", "راجع إعدادات الصوت واختبر مكالمة من صفحة الاتصال."],
  ["knowledge", "قاعدة المعرفة", "knowledge", "أضف معلومات النشاط من قاعدة المعرفة في البوابة."],
  ["crm_contacts", "سجل العملاء", "crm", "سجّل بيانات مؤكدة عبر نموذج التواصل الآمن."],
  ["followups", "المتابعة", "crm", "راجع الطلبات المفتوحة من صفحة العملاء."],
  ["bookings", "الحجوزات والتقويم", "crm", "مسؤول المنصة يهيئ مزود التقويم؛ حالة الحجز تعتمد على إيصال مؤكد."],
  ["dashboard", "لوحة التحكم", "voice", "سجل الدخول بحساب المنشأة."],
  ["telegram", "تيليجرام", "integration", "اربط المحادثة الخاصة بحساب بوابة معتمد بواسطة مسؤول المنصة."],
  ["whatsapp", "واتساب", "integration", "اضبط حساب Meta ورقم واتساب والـ webhook واختبر الاستقبال."],
  ["messenger", "ماسنجر", "integration", "اربط صفحة Meta وفعّل اشتراك الرسائل في الـ webhook."],
  ["facebook", "فيسبوك", "integration", "جهّز مسودة وراجعها قبل النشر من حساب الصفحة."],
  ["instagram", "إنستجرام", "integration", "جهّز مسودة وراجعها قبل النشر من حساب النشاط."],
  ["zoho_crm", "Zoho CRM", "integration", "مسؤول المنصة يدير الاتصال؛ راجع حالة التنفيذ والإيصالات."],
  ["zoho_desk", "Zoho Desk", "integration", "مسؤول المنصة يهيئ منظمة وقسم الخدمة ويختبر الاتصال."],
  ["zoho_bookings", "Zoho Bookings", "integration", "مسؤول المنصة يهيئ الخدمة؛ التوفر والحجز يحتاجان تحققًا."],
  ["zoho_billing", "Zoho Billing", "integration", "مسؤول المنصة يدير الربط؛ أي إجراء مالي يحتاج تفويضًا وإيصالًا."],
  ["zoho_books", "Zoho Books", "integration", "مسؤول المنصة يحدد المنظمة والصلاحيات ويختبر الاتصال."],
  ["zoho_mail", "Zoho Mail", "integration", "مسؤول المنصة يهيئ البريد؛ الإرسال يحتاج تفويضًا."],
];

export function canUseCapability(role: OwnerRole, permission: string): boolean {
  if (role === "platform_owner" || role === "tenant_admin") return true;
  return role === "employee" && ["voice", "knowledge"].includes(permission);
}

export async function discoverCapabilities(env: CapabilityEnv, slug: string, role: OwnerRole, channel: string) {
  const privileged = canUseCapability(role, "integration");
  const settings = privileged ? await Promise.allSettled([
    env.DB.prepare("SELECT service, enabled FROM zoho_integrations WHERE tenant_slug = ?").bind(slug).all<{ service: string; enabled: number }>(),
    env.DB.prepare("SELECT enabled FROM calendar_integrations WHERE tenant_slug = ?").bind(slug).first<{ enabled: number }>(),
    env.DB.prepare("SELECT 1 FROM telegram_links WHERE tenant_slug = ? LIMIT 1").bind(slug).first(),
    env.DB.prepare("SELECT 1 FROM company_settings WHERE tenant_slug = ? AND page_id IS NOT NULL AND token_enc IS NOT NULL").bind(slug).first(),
  ]) : [];
  const zoho = settings[0]?.status === "fulfilled" ? settings[0].value.results : null;
  const calendar = settings[1]?.status === "fulfilled" ? settings[1].value : undefined;
  const telegram = settings[2]?.status === "fulfilled" ? settings[2].value : undefined;
  const metaPage = settings[3]?.status === "fulfilled" ? settings[3].value : undefined;
  const all = catalog.map(([id, label, permission, setup]) => {
    const authorized = canUseCapability(role, permission);
    let status: CapabilityStatus = "implemented";
    if (channel === id && id === "dashboard") status = "operational";
    else if (id === "telegram" && privileged) status = telegram === undefined ? "unverified" : telegram && env.TELEGRAM_BOT_TOKEN && (env.TELEGRAM_WEBHOOK_SECRET || env.TELEGRAM_VERIFY_TOKEN) ? "configured" : "unavailable";
    else if (id === "bookings" && privileged) status = calendar === undefined ? "unverified" : calendar?.enabled ? "configured" : "unavailable";
    else if (["zoho_crm", "zoho_desk", "zoho_bookings", "zoho_billing"].includes(id) && privileged)
      status = zoho == null ? "unverified" : zoho.some(row => row.service === id.slice(5) && row.enabled === 1) ? "configured" : "unavailable";
    else if (["facebook", "messenger"].includes(id) && privileged)
      status = env.COMPANY_OPERATIONS !== "enabled" ? "unavailable" : metaPage === undefined ? "unverified" : metaPage ? "configured" : "unavailable";
    else if (id === "whatsapp" && privileged)
      status = env.COMPANY_OPERATIONS === "enabled" && env.WHATSAPP_TENANT === slug && env.WHATSAPP_PHONE_ID &&
        env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_VERIFY_TOKEN && env.META_APP_SECRET ? "configured" : "unavailable";
    else if (["zoho_books", "zoho_mail", "instagram"].includes(id)) status = "unavailable";
    else if (permission === "integration" || id === "voice_calls") status = "unverified";
    return { id, label, permission, setup, authorized, status };
  });
  for (const [id, label] of Object.entries(businessSkillLabels)) {
    if (!privileged) break;
    all.push({ id, label, permission: "workflow", setup: "", authorized: true,
      status: businessSkillAvailable(env, id) ? "implemented" : "unavailable" });
  }
  return all;
}
