// ============================================================================
// Report pack - saved reports delivered as one artifact, on the cadence the
// owner asked for.
// ============================================================================
// Intended path: src/lib/skills/report-pack.ts
//
// A pack is a tenant-scoped definition: which saved reports (report_definitions
// ids written by report-builder), which cadence, which channel. Running it runs
// every member report through the caller's runner and stitches the outputs into
// ONE artifact document. A member that is dead is named as «غير متاح» in the
// same document: it never stops the pack, never turns into a question and never
// contributes a number.
//
// SCHEDULING IS NEVER CLAIMED. This repository has Cloudflare cron triggers
// (wrangler.toml [triggers]) but no scheduler a skill can create at run time and
// no table a pack could be registered in: the cron handler (src/index.ts) runs
// fixed maintenance work. So a saved cadence creates a dated reminder task in
// business_tasks and says so in the same breath. `schedule.active` stays false,
// `scheduler_ref` stays null, and validatePack rejects an active schedule that
// has no scheduler reference.
//
// Rules:
//   - tenant_slug scopes every statement. It comes from the caller, never from
//     brief text, a row, or a member report.
//   - Never invent a number. The pack adds no totals and never feeds one
//     report's figure into another's arithmetic: each member keeps its own
//     period, source and universe (shared/chain-seams.md, "two universes").
//   - Missing is "غير متاح" with the member's name, never zero, never omitted.
//   - Amounts are EGP with the ISO code; dates are Africa/Cairo.
//   - No external write. The only writes are the tenant's own pack row in
//     report_definitions, its reminder row in business_tasks, and (Telegram
//     only) a review row in company_tasks. Nothing is sent.
//   - Self-contained: no imports, so it runs in the Worker, under `node --test`
//     (type stripping) and in the skill's own test unchanged.

export const REPORT_PACK_SKILL_ID = "report-pack";
export const PACK_VERSION = 1;
export const MISSING_AR = "غير متاح";
export const CURRENCY = "EGP";
export const CAIRO_TIME_ZONE = "Africa/Cairo";
export const DEFINITIONS_TABLE = "report_definitions";
export const TASKS_TABLE = "business_tasks";
export const APPROVALS_TABLE = "company_tasks";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
export const REPORT_ID_PATTERN = /^rpt-[a-f0-9]{40}$/u;
export const PACK_ID_PATTERN = /^pack-[a-f0-9]{40}$/u;
export const MAX_PACK_REPORTS = 12;

export const PACK_CADENCES = ["one-off", "weekly", "monthly"] as const;
export type PackCadence = (typeof PACK_CADENCES)[number];
export const PACK_CHANNELS = ["portal", "email", "telegram"] as const;
export type PackChannel = (typeof PACK_CHANNELS)[number];

/**
 * The honest scheduling fact of this runtime. Cron triggers exist, but they are
 * deployment configuration (wrangler.toml) and run fixed maintenance work; no
 * skill can create a cron, a timer, or a per-tenant schedule row. Kept as a
 * constant so the document, the reply and the test read the same answer.
 */
export const SCHEDULER_AVAILABLE: boolean = false;
export const REMINDER_HOUR_CAIRO = 8;

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;
const SAFE_NAME_MAX = 80;

// ---------------------------------------------------------------------------
// Minimal D1 surface (a real D1Database is structurally compatible)
// ---------------------------------------------------------------------------
interface D1ResultMeta { changes?: number }
interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: D1ResultMeta }>;
}
export interface D1Like { prepare(sql: string): D1Prepared }
export interface ReportPackEnv { DB: D1Like }

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new Error("invalid_tenant_slug");
}

function isMissingTable(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return /no such (?:table|column|index)/iu.test(message) || /has no column named/iu.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function cleanName(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f#`*_<>]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, SAFE_NAME_MAX);
}

// ---------------------------------------------------------------------------
// Cairo calendar (DST-safe, integer day numbers)
// ---------------------------------------------------------------------------
const cairoDayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: CAIRO_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  numberingSystem: "latn", calendar: "iso8601",
});

const cairoClock = new Intl.DateTimeFormat("en-CA", {
  timeZone: CAIRO_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  numberingSystem: "latn", calendar: "iso8601",
});

export function cairoToday(now: Date = new Date()): string {
  const parts = cairoDayFormat.formatToParts(now);
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function dayNumber(iso: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(iso)) return null;
  const parsed = Date.parse(iso + "T00:00:00Z");
  return Number.isFinite(parsed) ? Math.round(parsed / DAY_MS) : null;
}

function cairoParts(epochSeconds: number): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = cairoClock.formatToParts(new Date(epochSeconds * 1000));
  const read = (type: string) => Number(parts.find(part => part.type === type)?.value ?? 0);
  return { year: read("year"), month: read("month"), day: read("day"), hour: read("hour"), minute: read("minute") };
}

/** Seconds Cairo is ahead of UTC at that instant (2 in winter, 3 in summer). */
function cairoOffsetSeconds(epochSeconds: number): number {
  const p = cairoParts(epochSeconds);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, Math.floor(epochSeconds % 60)) / 1000;
  return wallAsUtc - epochSeconds;
}

/** The instant (epoch seconds) of a Cairo wall-clock hour on a Cairo day. */
function cairoWallTime(day: number, hour: number): number {
  const guess = day * DAY_SECONDS + hour * 3600;
  const first = guess - cairoOffsetSeconds(guess);
  return guess - cairoOffsetSeconds(first);
}

const WEEKDAYS_AR = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"] as const;
const AR_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"] as const;

export function formatCairoWhen(epochSeconds: number): string {
  const p = cairoParts(epochSeconds);
  const weekday = WEEKDAYS_AR[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  const period = p.hour < 12 ? "الصبح" : p.hour < 17 ? "الضهر" : p.hour < 20 ? "العصر" : "بالليل";
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const minute = p.minute ? `:${String(p.minute).padStart(2, "0")}` : "";
  return `${weekday} ${p.day} ${AR_MONTHS[p.month - 1]} ${p.year}، الساعة ${hour12}${minute} ${period}`;
}

/** Machine-readable Cairo stamp for the document header: date and 24h time. */
export function formatCairoStamp(now: Date): string {
  const p = cairoParts(Math.floor(now.getTime() / 1000));
  return `${cairoToday(now)} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/**
 * The next time a cadence comes round, in epoch seconds, or null for one-off.
 * Weekly is Thursday 08:00 Cairo (the last working day of Egypt's Sunday-
 * Thursday week), monthly is the 1st at 08:00. These are the defaults the
 * reminder carries; the owner can move the task's date.
 */
export function nextOccurrence(cadence: PackCadence, now: Date = new Date()): number | null {
  if (cadence === "one-off") return null;
  const today = dayNumber(cairoToday(now));
  if (today === null) return null;
  const nowMs = now.getTime();
  if (cadence === "weekly") {
    const weekday = new Date(today * DAY_MS).getUTCDay();
    let target = today + ((4 - weekday + 7) % 7);
    let at = cairoWallTime(target, REMINDER_HOUR_CAIRO);
    if (at * 1000 <= nowMs) { target += 7; at = cairoWallTime(target, REMINDER_HOUR_CAIRO); }
    return at;
  }
  const date = new Date(today * DAY_MS);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  let target = Math.floor(Date.UTC(year, month, 1) / DAY_MS);
  let at = cairoWallTime(target, REMINDER_HOUR_CAIRO);
  if (at * 1000 <= nowMs) {
    target = Math.floor(Date.UTC(year, month + 1, 1) / DAY_MS);
    at = cairoWallTime(target, REMINDER_HOUR_CAIRO);
  }
  return at;
}

// ---------------------------------------------------------------------------
// Labels and counts
// ---------------------------------------------------------------------------
export function cadenceLabel(cadence: PackCadence): string {
  return cadence === "weekly" ? "أسبوعي" : cadence === "monthly" ? "شهري" : "مرة واحدة";
}

export function channelLabel(channel: PackChannel): string {
  return channel === "portal" ? "البوابة" : channel === "email" ? "البريد الإلكتروني" : "تيليجرام";
}

function reportCount(count: number): string {
  if (count === 0) return "مفيش تقارير";
  if (count === 1) return "تقرير واحد";
  if (count === 2) return "تقريران";
  return `${count} تقارير`;
}

// ---------------------------------------------------------------------------
// The pack definition
// ---------------------------------------------------------------------------
export interface PackMember { id: string; name: string }

export interface PackSchedule {
  /** True only when a scheduler row was actually created and is referenced. */
  active: boolean;
  state: "scheduler" | "reminder" | "none";
  scheduler_ref: string | null;
  reminder_task_id: string | null;
}

export interface PackDefinition {
  version: typeof PACK_VERSION;
  kind: "pack";
  id: string;
  tenant: string;
  name: string;
  reports: PackMember[];
  /** The cadence the owner asked for. It is not a live schedule by itself. */
  cadence: PackCadence;
  channels: PackChannel[];
  schedule: PackSchedule;
  created_at: string;
  updated_at: string;
  assumptions: string[];
}

export interface PackSummary {
  id: string;
  name: string;
  cadence: PackCadence;
  channels: PackChannel[];
  schedule_active: boolean;
  updated_at: number;
}

export interface PackValidation { ok: boolean; errors: string[] }

export function validatePack(pack: PackDefinition): PackValidation {
  const errors: string[] = [];
  if (!isRecord(pack)) return { ok: false, errors: ["التعريف ليس كائنًا."] };
  if (pack.version !== PACK_VERSION) errors.push("إصدار تعريف الحزمة غير مدعوم.");
  if (pack.kind !== "pack") errors.push("التعريف مش حزمة.");
  if (!PACK_ID_PATTERN.test(String(pack.id ?? ""))) errors.push("معرف الحزمة غير صالح.");
  if (typeof pack.tenant !== "string" || !TENANT_SLUG_PATTERN.test(pack.tenant)) errors.push("منشأة التعريف غير صالحة.");
  const name = String(pack.name ?? "");
  if (name.trim().length < 2 || name.length > SAFE_NAME_MAX) errors.push("اسم الحزمة مطلوب (٢-٨٠ حرفًا).");
  const reports = Array.isArray(pack.reports) ? pack.reports : [];
  if (reports.length < 1) errors.push("الحزمة محتاجة تقريرًا واحدًا على الأقل.");
  if (reports.length > MAX_PACK_REPORTS) errors.push(`الحد الأقصى ${MAX_PACK_REPORTS} تقارير في الحزمة.`);
  const seen = new Set<string>();
  for (const member of reports) {
    if (!REPORT_ID_PATTERN.test(String(member?.id ?? ""))) errors.push("معرف تقرير غير صالح في الحزمة.");
    if (seen.has(member?.id)) errors.push(`تقرير مكرر في الحزمة: ${String(member?.id).slice(0, 12)}`);
    seen.add(member?.id);
    if (typeof member?.name !== "string" || !member.name.trim()) errors.push("تقرير في الحزمة بدون اسم.");
  }
  if (!PACK_CADENCES.includes(pack.cadence)) errors.push("الدورية غير معروفة.");
  const channels = Array.isArray(pack.channels) ? pack.channels : [];
  if (!channels.includes("portal")) errors.push("تسليم البوابة مطلوب دايمًا.");
  if (new Set(channels).size !== channels.length) errors.push("قناة مكررة.");
  if (channels.some(channel => !PACK_CHANNELS.includes(channel))) errors.push("قناة تسليم غير معروفة.");
  const schedule = pack.schedule;
  if (!isRecord(schedule)) errors.push("حالة الجدولة غير صالحة.");
  else {
    // A schedule claim is only valid with a real scheduler reference. This is
    // the structural guard against storing a cadence string as a schedule.
    if (schedule.active === true && (schedule.state !== "scheduler" || typeof schedule.scheduler_ref !== "string" || !schedule.scheduler_ref.trim())) {
      errors.push("الجدولة مش متفعّلة من غير مرجع جدولة حقيقي.");
    }
    if (schedule.active !== true && schedule.scheduler_ref !== null && schedule.scheduler_ref !== undefined) {
      errors.push("مرجع جدولة من غير جدولة متفعّلة.");
    }
    if (schedule.state === "reminder" && typeof schedule.reminder_task_id !== "string") errors.push("التذكير من غير مهمة.");
    if (schedule.state === "none" && schedule.reminder_task_id !== null && schedule.reminder_task_id !== undefined) errors.push("مهمة تذكير من غير حالة تذكير.");
  }
  if (!Array.isArray(pack.assumptions) || pack.assumptions.some(line => typeof line !== "string" || line.length > 300)) {
    errors.push("قائمة الافتراضات غير صالحة.");
  }
  return { ok: errors.length === 0, errors };
}

function canonicalPack(pack: PackDefinition): string {
  return JSON.stringify({
    version: pack.version,
    kind: pack.kind,
    id: pack.id,
    tenant: pack.tenant,
    name: pack.name,
    reports: pack.reports.map(member => ({ id: member.id, name: member.name })),
    cadence: pack.cadence,
    channels: [...pack.channels],
    schedule: {
      active: pack.schedule?.active === true,
      state: pack.schedule?.state ?? "none",
      scheduler_ref: pack.schedule?.scheduler_ref ?? null,
      reminder_task_id: pack.schedule?.reminder_task_id ?? null,
    },
    created_at: pack.created_at,
    updated_at: pack.updated_at,
    assumptions: [...pack.assumptions],
  });
}

/**
 * A stored row can be old or hand-edited. An active schedule that this runtime
 * cannot verify is downgraded to the reminder it really is, never repeated.
 */
function normalizeSchedule(pack: PackDefinition): PackDefinition {
  const schedule = pack.schedule;
  if (!schedule || typeof schedule !== "object") {
    return { ...pack, schedule: { active: false, state: "none", scheduler_ref: null, reminder_task_id: null } };
  }
  if (schedule.active === true && (SCHEDULER_AVAILABLE !== true || !schedule.scheduler_ref)) {
    return {
      ...pack,
      schedule: {
        active: false,
        state: schedule.reminder_task_id ? "reminder" : "none",
        scheduler_ref: null,
        reminder_task_id: schedule.reminder_task_id ?? null,
      },
    };
  }
  return pack;
}

export function packId(tenant: string, name: string): Promise<string> {
  const encoder = new TextEncoder();
  return crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(["report-pack", tenant, name])))
    .then(digest => "pack-" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 40));
}

function reminderId(id: string): string {
  return "pack-rem-" + id.slice(5);
}

// ---------------------------------------------------------------------------
// Store: the tenant's own rows, saved and verified by re-read
// ---------------------------------------------------------------------------
export async function loadPack(env: ReportPackEnv, tenant: string, id: string): Promise<PackDefinition | null> {
  assertTenant(tenant);
  if (!PACK_ID_PATTERN.test(String(id ?? ""))) return null;
  try {
    const row = await env.DB.prepare(`SELECT definition FROM ${DEFINITIONS_TABLE} WHERE id=? AND tenant_slug=?`)
      .bind(id, tenant).first<{ definition: string }>();
    if (!row) return null;
    const parsed = JSON.parse(row.definition) as PackDefinition;
    if (!parsed || parsed.kind !== "pack" || parsed.tenant !== tenant) return null;
    return normalizeSchedule(parsed);
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

export async function listPacks(
  env: ReportPackEnv, tenant: string,
): Promise<{ available: boolean; packs: PackSummary[] }> {
  assertTenant(tenant);
  try {
    const rows = await env.DB.prepare(`SELECT id,name,definition,updated_at FROM ${DEFINITIONS_TABLE}
      WHERE tenant_slug=? AND id LIKE 'pack-%' ORDER BY updated_at DESC,id LIMIT 50`)
      .bind(tenant).all<{ id: string; name: string; definition: string; updated_at: number }>();
    const packs: PackSummary[] = [];
    for (const row of rows.results) {
      try {
        const parsed = normalizeSchedule(JSON.parse(row.definition) as PackDefinition);
        if (parsed.kind !== "pack" || parsed.tenant !== tenant) continue;
        packs.push({
          id: row.id, name: row.name, cadence: parsed.cadence,
          channels: Array.isArray(parsed.channels) ? parsed.channels : ["portal"],
          schedule_active: parsed.schedule?.active === true, updated_at: row.updated_at,
        });
      } catch { /* a malformed row is not listed as a usable pack */ }
    }
    return { available: true, packs };
  } catch (error) {
    if (isMissingTable(error)) return { available: false, packs: [] };
    throw error;
  }
}

async function listSavedReports(
  env: ReportPackEnv, tenant: string,
): Promise<{ available: boolean; reports: PackMember[] }> {
  try {
    const rows = await env.DB.prepare(`SELECT id,name FROM ${DEFINITIONS_TABLE}
      WHERE tenant_slug=? AND id LIKE 'rpt-%' ORDER BY updated_at DESC,id LIMIT 50`)
      .bind(tenant).all<{ id: string; name: string }>();
    return { available: true, reports: rows.results.map(row => ({ id: row.id, name: cleanName(row.name) })) };
  } catch (error) {
    if (isMissingTable(error)) return { available: false, reports: [] };
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The reminder: the only recurring thing this runtime can actually create
// ---------------------------------------------------------------------------
export interface ReminderReceipt {
  ok: boolean;
  available: boolean;
  id: string | null;
  due_at: number | null;
  detail: string;
}

function noReminder(detail: string): ReminderReceipt {
  return { ok: false, available: true, id: null, due_at: null, detail };
}

/** A task is live while it is open; done or cancelled means it is closed. */
function isOpenTask(status: string | null | undefined): boolean {
  return status === "open" || status === "in_progress";
}

async function armReminder(
  env: ReportPackEnv, tenant: string, pack: PackDefinition, now: Date,
): Promise<ReminderReceipt> {
  const dueAt = nextOccurrence(pack.cadence, now);
  if (dueAt === null) return noReminder("مرة واحدة، فمفيش تذكير متكرر.");
  const id = reminderId(pack.id);
  const title = `تشغيل حزمة التقارير: ${pack.name}`.slice(0, 200);
  const details = `تذكير ${cadenceLabel(pack.cadence)} لتشغيل الحزمة «${pack.name}». مفيش تشغيل تلقائي: افتح المحادثة وقل «شغّل حزمة ${pack.name}» أو شغّلها من البوابة.`
    .slice(0, 1000);
  try {
    await env.DB.prepare(`INSERT INTO ${TASKS_TABLE} (id,tenant_slug,title,details,due_at,source_kind,source_id)
      VALUES (?,?,?,?,?,'chat',?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, details=excluded.details, due_at=excluded.due_at,
        status=CASE WHEN ${TASKS_TABLE}.status IN ('done','cancelled') THEN 'open' ELSE ${TASKS_TABLE}.status END,
        updated_at=unixepoch()
      WHERE ${TASKS_TABLE}.tenant_slug=excluded.tenant_slug`)
      .bind(id, tenant, title, details, dueAt, pack.id).run();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { ok: false, available: false, id: null, due_at: null, detail: `التذكير غير متاح: جدول ${TASKS_TABLE} غير منشور (migration-025).` };
  }
  const saved = await env.DB.prepare(`SELECT id,due_at FROM ${TASKS_TABLE}
    WHERE id=? AND tenant_slug=? AND status IN ('open','in_progress')`)
    .bind(id, tenant).first<{ id: string; due_at: number | null }>();
  if (!saved) return noReminder("التذكير لم يتأكد بإعادة القراءة؛ مفيش تشغيل تلقائي.");
  return {
    ok: true, available: true, id: saved.id, due_at: saved.due_at,
    detail: `تذكير في المهام يوم ${formatCairoWhen(dueAt)}.`,
  };
}

async function cancelReminder(env: ReportPackEnv, tenant: string, id: string): Promise<void> {
  try {
    await env.DB.prepare(`UPDATE ${TASKS_TABLE} SET status='cancelled', updated_at=unixepoch()
      WHERE id=? AND tenant_slug=? AND status='open'`).bind(id, tenant).run();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
}

async function readReminder(
  env: ReportPackEnv, tenant: string, id: string | null,
): Promise<{ status: string; due_at: number | null } | null> {
  if (!id) return null;
  try {
    return await env.DB.prepare(`SELECT status,due_at FROM ${TASKS_TABLE} WHERE id=? AND tenant_slug=?`)
      .bind(id, tenant).first<{ status: string; due_at: number | null }>();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Saving a pack
// ---------------------------------------------------------------------------
export interface SavePackRequest {
  name: string;
  reports: string[];
  cadence: PackCadence;
  channels?: PackChannel[];
}

export interface PackSaveResult {
  ok: boolean;
  available: boolean;
  pack?: PackDefinition;
  reminder: ReminderReceipt;
  detail: string;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

async function resolveMembers(
  env: ReportPackEnv, tenant: string, ids: string[],
): Promise<{ ok: true; members: PackMember[] } | { ok: false; available: boolean; detail: string }> {
  const members: PackMember[] = [];
  for (const id of ids) {
    if (!REPORT_ID_PATTERN.test(id)) return { ok: false, available: true, detail: `معرف تقرير غير صالح: ${id.slice(0, 24)}` };
    let row: { id: string; name: string } | null;
    try {
      row = await env.DB.prepare(`SELECT id,name FROM ${DEFINITIONS_TABLE} WHERE id=? AND tenant_slug=? AND id LIKE 'rpt-%'`)
        .bind(id, tenant).first<{ id: string; name: string }>();
    } catch (error) {
      if (!isMissingTable(error)) throw error;
      return { ok: false, available: false, detail: `التقارير المحفوظة غير متاحة: جدول ${DEFINITIONS_TABLE} غير منشور (migration-047).` };
    }
    if (!row) return { ok: false, available: true, detail: `تقرير غير موجود في منشأتك: ${id}` };
    members.push({ id: row.id, name: cleanName(row.name) });
  }
  return { ok: true, members };
}

export async function savePack(
  env: ReportPackEnv, tenant: string, request: SavePackRequest, now: Date = new Date(),
): Promise<PackSaveResult> {
  assertTenant(tenant);
  const name = cleanName(request.name);
  const ids = unique(Array.isArray(request.reports) ? request.reports.filter(item => typeof item === "string") : []);
  const cadence: PackCadence = PACK_CADENCES.includes(request.cadence) ? request.cadence : "monthly";
  const channels = unique([
    "portal" as PackChannel,
    ...(Array.isArray(request.channels) ? request.channels.filter(channel => PACK_CHANNELS.includes(channel) && channel !== "portal") : []),
  ]);
  if (name.trim().length < 2) {
    return { ok: false, available: true, reminder: noReminder("مفيش تذكير."), detail: "اسم الحزمة مطلوب (٢-٨٠ حرفًا)." };
  }
  if (!ids.length) {
    return { ok: false, available: true, reminder: noReminder("مفيش تذكير."), detail: "الحزمة محتاجة تقريرًا واحدًا على الأقل من تقاريرك المحفوظة." };
  }
  if (ids.length > MAX_PACK_REPORTS) {
    return { ok: false, available: true, reminder: noReminder("مفيش تذكير."), detail: `الحد الأقصى ${MAX_PACK_REPORTS} تقارير في الحزمة.` };
  }
  const resolved = await resolveMembers(env, tenant, ids);
  if (!resolved.ok) {
    return { ok: false, available: resolved.available, reminder: noReminder("مفيش تذكير."), detail: resolved.detail };
  }
  const id = await packId(tenant, name);
  const existing = await loadPack(env, tenant, id);
  const nowIso = now.toISOString();
  const assumptions: string[] = [];
  if (cadence === "weekly") assumptions.push("يوم التذكير الافتراضي: الخميس ٨ الصبح بتوقيت القاهرة (آخر يوم عمل في أسبوع الأحد-الخميس).");
  if (cadence === "monthly") assumptions.push("يوم التذكير الافتراضي: أول الشهر ٨ الصبح بتوقيت القاهرة.");
  assumptions.push(
    "الدورية المطلوبة محفوظة كطلب: مفيش تشغيل تلقائي، والتذكير مهمة بتاريخ تقدر تعدله.",
    "المبالغ بالجنيه المصري (EGP)، والتواريخ بتوقيت القاهرة (Africa/Cairo).",
  );

  const provisional: PackDefinition = {
    version: PACK_VERSION, kind: "pack", id, tenant, name,
    reports: resolved.members, cadence, channels,
    schedule: { active: false, state: "none", scheduler_ref: null, reminder_task_id: null },
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
    assumptions,
  };
  const existingReminder = existing?.schedule?.reminder_task_id ?? null;
  let reminder: ReminderReceipt;
  if (cadence === "one-off") {
    if (existingReminder) await cancelReminder(env, tenant, existingReminder);
    reminder = noReminder("مرة واحدة، فمفيش تذكير متكرر.");
  } else {
    reminder = await armReminder(env, tenant, provisional, now);
    // A reminder that is still open in the owner's task list stays real even
    // if this save could not re-date it: point at it instead of dropping it.
    // A done or cancelled one is not renewed by pointing at it again.
    if (!reminder.ok && existingReminder) {
      const previous = await readReminder(env, tenant, existingReminder);
      if (previous && isOpenTask(previous.status)) {
        reminder = { ok: false, available: true, id: existingReminder, due_at: previous.due_at,
          detail: reminder.detail + " التذكير القديم لسه موجود في المهام." };
      } else {
        reminder = { ok: false, available: reminder.available, id: null, due_at: null,
          detail: reminder.detail + " التذكير القديم اتقفل أو اتشال، فمفيش تذكير شغال." };
      }
    }
  }
  const pack: PackDefinition = {
    ...provisional,
    schedule: reminder.id
      ? { active: false, state: "reminder", scheduler_ref: null, reminder_task_id: reminder.id }
      : { active: false, state: "none", scheduler_ref: null, reminder_task_id: null },
    updated_at: nowIso,
  };
  const validation = validatePack(pack);
  if (!validation.ok) {
    if (reminder.id && !existing) await cancelReminder(env, tenant, reminder.id);
    return { ok: false, available: true, reminder, detail: "تعريف الحزمة غير صالح: " + validation.errors.join("؛ ") };
  }
  try {
    await env.DB.prepare(`INSERT INTO ${DEFINITIONS_TABLE} (id,tenant_slug,name,definition,created_at,updated_at)
      VALUES (?,?,?,?,unixepoch(),unixepoch())
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, definition=excluded.definition, updated_at=unixepoch()
      WHERE ${DEFINITIONS_TABLE}.tenant_slug=excluded.tenant_slug`)
      .bind(id, tenant, name, canonicalPack(pack)).run();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    if (reminder.id && !existing) await cancelReminder(env, tenant, reminder.id);
    return {
      ok: false, available: false, reminder,
      detail: `حفظ الحزم غير متاح: جدول ${DEFINITIONS_TABLE} غير منشور (migration-047).`,
    };
  }
  const saved = await loadPack(env, tenant, id);
  if (!saved || canonicalPack(saved) !== canonicalPack(pack)) {
    return { ok: false, available: true, reminder, detail: "الحفظ لم يتأكد بإعادة القراءة." };
  }
  const scheduleLine = reminder.ok
    ? `مفيش تشغيل تلقائي؛ ${reminder.detail}`
    : `مفيش تشغيل تلقائي. ${reminder.detail}`;
  return {
    ok: true, available: true, pack: saved, reminder,
    detail: `${existing ? "حدّثت" : "حفظت"} الحزمة «${saved.name}» (${reportCount(saved.reports.length)}). ${scheduleLine}`,
  };
}

// ---------------------------------------------------------------------------
// Running a pack
// ---------------------------------------------------------------------------
export type ReportRunner = (id: string) => Promise<{ document: string } | null>;

export interface RunPackOptions {
  runReport: ReportRunner;
  now?: Date;
  /** Channels named in this request, honoured for this run only. */
  channels?: PackChannel[];
}

export interface PackRunMember {
  id: string;
  name: string;
  ok: boolean;
  document: string | null;
  reason: string | null;
}

export interface PackApproval {
  channel: PackChannel;
  task_id: string | null;
  detail: string;
}

export interface PackArtifact { title: string; mime: string; document: string }

export interface PackScheduleView {
  active: boolean;
  scheduler_ref: string | null;
  reminder_status: string | null;
  reminder_due_at: number | null;
}

export interface PackRun {
  ok: true;
  pack_id: string;
  tenant: string;
  name: string;
  ran_at: string;
  members: PackRunMember[];
  included: number;
  failed: number;
  artifact: PackArtifact;
  voice_summary: string;
  schedule: PackScheduleView;
  approvals: PackApproval[];
  reminder: ReminderReceipt | null;
  detail: string;
}

async function liveMemberName(env: ReportPackEnv, tenant: string, member: PackMember): Promise<string> {
  try {
    const row = await env.DB.prepare(`SELECT name FROM ${DEFINITIONS_TABLE} WHERE id=? AND tenant_slug=? AND id LIKE 'rpt-%'`)
      .bind(member.id, tenant).first<{ name: string }>();
    return row?.name ? cleanName(row.name) : member.name;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return member.name;
  }
}

function scheduleView(pack: PackDefinition, reminder: { status: string; due_at: number | null } | null): PackScheduleView {
  return {
    active: pack.schedule?.active === true,
    scheduler_ref: pack.schedule?.scheduler_ref ?? null,
    reminder_status: reminder?.status ?? null,
    reminder_due_at: reminder && (reminder.status === "open" || reminder.status === "in_progress") ? reminder.due_at : null,
  };
}

export async function runPack(
  env: ReportPackEnv, tenant: string, packOrId: string | PackDefinition, options: RunPackOptions,
): Promise<PackRun> {
  assertTenant(tenant);
  const pack = typeof packOrId === "string" ? await loadPack(env, tenant, packOrId) : packOrId;
  if (!pack || pack.kind !== "pack" || pack.tenant !== tenant) throw new Error("pack_not_found");
  const now = options.now ?? new Date();
  const requestedChannels = Array.isArray(options.channels)
    ? options.channels.filter(channel => PACK_CHANNELS.includes(channel))
    : [];
  // A channel named in the request is honoured for this run only: the saved
  // definition keeps what was saved, the run's document and approvals don't.
  const delivery: PackDefinition = requestedChannels.some(channel => !pack.channels.includes(channel))
    ? { ...pack, channels: unique(["portal", ...pack.channels, ...requestedChannels]) }
    : pack;
  const members: PackRunMember[] = [];
  // Sequential on purpose: one pack is one owner's read, not a fan-out that
  // could saturate the tenant's D1. A member is tried once; a failure is a gap.
  for (const member of pack.reports) {
    const name = await liveMemberName(env, tenant, member);
    try {
      const result = await options.runReport(member.id);
      if (result && typeof result.document === "string" && result.document.trim()) {
        members.push({ id: member.id, name, ok: true, document: result.document, reason: null });
      } else {
        members.push({ id: member.id, name, ok: false, document: null, reason: MISSING_AR });
      }
    } catch {
      // The member's own error text is not repeated: it can carry another
      // scope's data. The gap is named, the pack continues.
      members.push({ id: member.id, name, ok: false, document: null, reason: MISSING_AR });
    }
  }
  const included = members.filter(member => member.ok).length;
  const failed = members.length - included;

  // Re-arm the reminder when it is gone, closed or already due; a run before
  // the date must not push the owner's reminder forward.
  let reminder: ReminderReceipt | null = null;
  const current = await readReminder(env, tenant, pack.schedule?.reminder_task_id ?? null);
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (pack.cadence !== "one-off" && (!current || !isOpenTask(current.status) || (current.due_at ?? 0) <= nowSeconds)) {
    const armed = await armReminder(env, tenant, pack, now);
    if (armed.ok) reminder = armed;
  }
  const reminderRow = reminder?.id ? { status: "open", due_at: reminder.due_at } : current;
  const view = scheduleView(pack, reminderRow);

  const document = renderPackDocument(delivery, members, now, view);
  const voice = packVoiceSummary(delivery, members, view);
  const approvals: PackApproval[] = [];
  if (delivery.channels.includes("email")) {
    approvals.push({
      channel: "email", task_id: null,
      detail: "الإرسال بالبريد من البوابة بعد اعتمادك على كارت الأرتيفاكت؛ مفيش إرسال تلقائي.",
    });
  }
  if (delivery.channels.includes("telegram")) {
    approvals.push(await queueTelegramApproval(env, tenant, delivery, members, now));
  }

  const gapNames = members.filter(member => !member.ok).map(member => member.name);
  const scheduleShort = view.active
    ? `الحزمة متجدولة (${view.scheduler_ref}).`
    : view.reminder_due_at
      ? `مفيش تشغيل تلقائي؛ التذكير يوم ${formatCairoWhen(view.reminder_due_at)}.`
      : "مفيش تشغيل تلقائي.";
  return {
    ok: true, pack_id: pack.id, tenant, name: pack.name,
    ran_at: cairoToday(now), members, included, failed,
    artifact: {
      title: `حزمة التقارير: ${pack.name} · ${cairoToday(now)}`,
      mime: "text/markdown; charset=utf-8",
      document,
    },
    voice_summary: voice,
    schedule: view,
    approvals,
    reminder,
    detail: `شغّلت الحزمة «${pack.name}»: ${reportCount(included)} تمام${gapNames.length ? ` و${reportCount(gapNames.length)} ناقص (${gapNames.join("، ")})` : ""}. الملف الكامل في الرد ده كتقرير واحد. ${scheduleShort}`,
  };
}

export function renderPackDocument(
  pack: PackDefinition, members: PackRunMember[], now: Date, schedule: PackScheduleView,
): string {
  const included = members.filter(member => member.ok).length;
  const failed = members.length - included;
  const scheduleLine = schedule.active
    ? `الجدولة: متجدولة (${schedule.scheduler_ref}).`
    : schedule.reminder_due_at
      ? `الجدولة: مفيش تشغيل تلقائي؛ تذكير مفتوح يوم ${formatCairoWhen(schedule.reminder_due_at)}.`
      : "الجدولة: مفيش تشغيل تلقائي.";
  const lines: string[] = [
    `## حزمة التقارير: ${pack.name} · ${cairoToday(now)}`,
    "",
    `المنشأة: ${pack.tenant} · وقت التشغيل: ${formatCairoStamp(now)} (Africa/Cairo)`,
    `التقارير في الحزمة: ${members.length} · اشتغلت: ${included} · ناقصة: ${failed}`,
    `الدورية المطلوبة: ${cadenceLabel(pack.cadence)} · ${scheduleLine}`,
    `القنوات: ${pack.channels.map(channelLabel).join("، ")} — التسليم التلقائي للبوابة فقط، وأي إرسال خارجها بعد الاعتماد.`,
    "",
  ];
  for (const member of members) {
    if (member.ok && member.document) {
      // Verbatim: the member report keeps its own headings, numbers, source
      // and period. The pack adds nothing to it and takes nothing out.
      lines.push(member.document.trim(), "");
    } else {
      lines.push(`### ${member.name} · ${MISSING_AR}`, `المعرّف: ${member.id}`, "",
        `التقرير ما اشتغلش في التشغيل ده. تعريفه محفوظ، وتقدر تشغله لوحده من منشئ التقارير تشوف السبب.`, "");
    }
  }
  if (failed) {
    lines.push("### الفجوات في الحزمة");
    for (const member of members.filter(entry => !entry.ok)) {
      lines.push(`- ${member.name} (${member.id}): ${MISSING_AR}`);
    }
    lines.push("");
  }
  lines.push("### افتراضات الحزمة");
  for (const assumption of pack.assumptions) lines.push(`- ${assumption}`);
  lines.push(
    "",
    `كل رقم جوه قسم التقرير اللي جابه بمصدره وفترته؛ الحزمة ما بتجمعش أرقام تقارير مختلفة. الناقص «${MISSING_AR}».`,
  );
  return lines.join("\n").replace(/\n{3,}/gu, "\n\n").trim();
}

export function packVoiceSummary(pack: PackDefinition, members: PackRunMember[], schedule: PackScheduleView): string {
  const included = members.filter(member => member.ok).length;
  const gaps = members.filter(member => !member.ok).map(member => member.name);
  const title = /^حزم/u.test(pack.name) ? pack.name : "حزمة " + pack.name;
  const parts = [included ? `${title}: ${reportCount(included)} تمام.` : `${title}: مفيش تقرير اشتغل.`];
  if (gaps.length) parts.push(`${reportCount(gaps.length)} ناقص: ${gaps.join("، ")}.`);
  parts.push("الملف كله في الرد ده.");
  if (schedule.active) parts.push("الحزمة متجدولة.");
  else if (schedule.reminder_due_at) parts.push(`مفيش تشغيل تلقائي؛ عندك تذكير يوم ${formatCairoWhen(schedule.reminder_due_at)}.`);
  else parts.push("مفيش تشغيل تلقائي.");
  return parts.join(" ");
}

async function queueTelegramApproval(
  env: ReportPackEnv, tenant: string, pack: PackDefinition, members: PackRunMember[], now: Date,
): Promise<PackApproval> {
  const gaps = members.filter(member => !member.ok).map(member => `${member.name}: ${MISSING_AR}`);
  const message = [
    `حزمة التقارير: ${pack.name} · ${cairoToday(now)}`,
    `التقارير: ${members.length} · اشتغلت: ${members.filter(member => member.ok).length} · ناقصة: ${gaps.length}`,
    ...gaps.map(line => `- ${line}`),
    "الملف الكامل في بوابة ميزان.",
  ].join("\n").slice(0, 4000);
  // The id carries the message, so a same-day rerun whose message changed is a
  // new approval row, and the pending one never keeps an older run's text.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(message));
  const messageKey = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 12);
  const id = `pack-msg-${pack.id.slice(5, 21)}-${cairoToday(now).replace(/-/gu, "")}-${messageKey}-tg`;
  try {
    await env.DB.prepare(`INSERT INTO ${APPROVALS_TABLE} (id,tenant_slug,role,brief,state,result)
      VALUES (?,?,'report-pack',?, 'review', ?)
      ON CONFLICT(id) DO UPDATE SET brief=excluded.brief, result=excluded.result
      WHERE ${APPROVALS_TABLE}.tenant_slug=excluded.tenant_slug`)
      .bind(id, tenant, `إرسال حزمة التقارير «${pack.name}» على تيليجرام بعد اعتمادك`, message).run();
    const saved = await env.DB.prepare(`SELECT id FROM ${APPROVALS_TABLE} WHERE id=? AND tenant_slug=?`)
      .bind(id, tenant).first<{ id: string }>();
    return saved
      ? { channel: "telegram", task_id: saved.id, detail: "طلب اعتماد الإرسال على تيليجرام اتسجل؛ مفيش رسالة اتبعتت." }
      : { channel: "telegram", task_id: null, detail: "طلب الاعتماد لم يتأكد بإعادة القراءة؛ مفيش إرسال." };
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { channel: "telegram", task_id: null, detail: "طلب الاعتماد غير متاح: جدول المهام غير منشور؛ مفيش إرسال." };
  }
}

// ---------------------------------------------------------------------------
// The owner's request: define once, run now, never claim a schedule
// ---------------------------------------------------------------------------
export interface PackReply {
  ok: boolean;
  text: string;
  pack?: PackDefinition;
  run?: PackRun;
  question?: string;
}

export interface HandlePackOptions {
  runReport: ReportRunner;
  now?: Date;
}

function normalizeArabic(value: string): string {
  return String(value ?? "").toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/gu, "")
    .replace(/[إأآٱ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .replace(/\s+/gu, " ")
    .trim();
}

const PACK_STOPWORDS = new Set(["تقرير", "تقارير", "الحزمه", "حزمه", "شهري", "اسبوعي", "كل", "علي", "عشان"]);

function matchReports(text: string, saved: PackMember[]): PackMember[] {
  const direct = saved.filter(entry =>
    text.includes(entry.id) || (normalizeArabic(entry.name).length >= 3 && text.includes(normalizeArabic(entry.name))));
  if (direct.length) return direct;
  const words = new Set(text.match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  const scored = saved.map(entry => ({
    entry,
    score: (normalizeArabic(entry.name).match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(word => words.has(word) && !PACK_STOPWORDS.has(word)).length,
  }));
  const best = Math.max(0, ...scored.map(item => item.score));
  const top = scored.filter(item => item.score === best && best >= 2);
  return top.length === 1 ? [top[0].entry] : [];
}

function matchPacks(text: string, packs: PackSummary[]): PackSummary[] {
  return packs.filter(entry =>
    text.includes(entry.id) || (normalizeArabic(entry.name).length >= 3 && text.includes(normalizeArabic(entry.name))));
}

function readCadence(text: string): PackCadence | null {
  // One-off first, then explicit recurring phrases, then the bare adjective:
  // a report *name* containing «شهري» must not override «كل أسبوع».
  if (/مره واحده|one-off|مره بس/u.test(text)) return "one-off";
  if (/كل اسبوع|اسبوعي|weekly/u.test(text)) return "weekly";
  if (/كل شهر|شهري|monthly/u.test(text)) return "monthly";
  return null;
}

function readChannels(text: string): { channels: PackChannel[]; unsupported: string[] } {
  const channels = new Set<PackChannel>(["portal"]);
  if (/تيليجرام|تليجرام|telegram/u.test(text)) channels.add("telegram");
  if (/ايميل|بريد|email|mail/u.test(text)) channels.add("email");
  const unsupported: string[] = [];
  if (/واتساب|واتس|whatsapp/u.test(text)) unsupported.push("واتساب");
  return { channels: [...channels], unsupported };
}

function nameFromRequest(text: string): string | null {
  const match = /["«]([^"»]{2,80})["»]/u.exec(text);
  return match ? cleanName(match[1]) : null;
}

export async function handlePackRequest(
  env: ReportPackEnv, tenant: string, brief: string, options: HandlePackOptions,
): Promise<PackReply> {
  assertTenant(tenant);
  const now = options.now ?? new Date();
  const raw = String(brief ?? "");
  const text = normalizeArabic(raw);
  const saved = await listSavedReports(env, tenant);
  const packList = await listPacks(env, tenant);
  const packs = packList.packs;
  const { channels, unsupported } = readChannels(text);
  const named = matchReports(text, saved.reports);
  const matchedPacks = matchPacks(text, packs);
  // Report names are data: a name like «تقرير المبيعات الشهري» is not a
  // cadence request, so it is removed before the cadence is read.
  const cadenceText = named.reduce((acc, entry) => acc.replace(normalizeArabic(entry.name), " "), text);
  const cadence = readCadence(cadenceText);
  const byCadence = cadence ? packs.filter(entry => entry.cadence === cadence) : [];
  const saveIntent = /احفظ|حفظ|اعمل حزمه|حزمه جديده|جهز|save|setup|اضبط/u.test(text);
  const runIntent = /شغل|هات|ابعت|ارسل|run|send/u.test(text);
  const listIntent = /قائمه|اعرض|list/u.test(text)
    || /ايه[^,،]{0,24}(?:عندي|حزم)/u.test(text)
    || /الحزم الموجوده/u.test(text);
  const channelNote = unsupported.length
    ? " الواتساب مش قناة تسليم للتقارير: التقارير بتوصل للبوابة، وبالاعتماد للبريد أو تيليجرام."
    : "";
  const approvalNote = (run: PackRun) => run.approvals.length
    ? " " + run.approvals.map(entry => entry.detail).join(" ")
    : "";

  // 1. A run of an existing pack: named, or the only one with that cadence.
  if (!named.length && (runIntent || (!saveIntent && cadence))) {
    const candidates = matchedPacks.length ? matchedPacks : byCadence;
    if (candidates.length === 1) {
      const run = await runPack(env, tenant, candidates[0].id, { runReport: options.runReport, now, channels });
      return { ok: true, run, text: run.artifact.document + "\n\n" + run.detail + channelNote + approvalNote(run) };
    }
    if (candidates.length > 1) {
      const question = `عندك أكتر من حزمة كده: ${candidates.map(entry => `«${entry.name}»`).join("، ")}. تحب أشغّل أنهي واحدة؟`;
      return { ok: false, question, text: question };
    }
  }

  // 2. Define (then run it once): a pack is only useful after its first delivery.
  if (named.length || saveIntent) {
    if (!saved.available) {
      const question = `التقارير المحفوظة غير متاحة دلوقتي، فمش هقدر أبني الحزمة. جرّب منشئ التقارير الأول.`;
      return { ok: false, question, text: question };
    }
    if (!named.length) {
      const question = saved.reports.length
        ? `إيه التقارير اللي تدخل في الحزمة؟ المحفوظ عندك: ${saved.reports.slice(0, 10).map(entry => `«${entry.name}»`).join("، ")}.`
        : "مفيش تقارير محفوظة عندك لسه. اعمل تقرير من منشئ التقارير الأول، وبعدها أجمعهالك في حزمة.";
      return { ok: false, question, text: question };
    }
    const packName = nameFromRequest(raw) ?? `حزمة: ${named[0].name}${named.length > 1 ? ` +${named.length - 1}` : ""}`;
    const savedPack = await savePack(env, tenant, {
      name: packName,
      reports: named.map(entry => entry.id),
      cadence: cadence ?? "monthly",
      channels,
    }, now);
    if (!savedPack.ok || !savedPack.pack) {
      return { ok: false, text: savedPack.detail + channelNote };
    }
    const run = await runPack(env, tenant, savedPack.pack, { runReport: options.runReport, now });
    return {
      ok: true, pack: savedPack.pack, run,
      text: run.artifact.document + "\n\n" + savedPack.detail + channelNote + approvalNote(run),
    };
  }

  // 3. List what is saved.
  if (listIntent) {
    if (!packList.available) return { ok: false, text: "قائمة الحزم غير متاحة: جدول التعريفات غير منشور." };
    if (!packs.length) return { ok: false, text: "مفيش حزم محفوظة عندك لسه. قول «احفظ حزمة من التقارير دي كل أسبوع» وأنا أجهزها." };
    const lines = packs.map(entry => `- «${entry.name}» · ${cadenceLabel(entry.cadence)} · ${entry.schedule_active ? "متجدلة" : "مفيش تشغيل تلقائي"} · ${entry.id}`);
    return { ok: true, text: ["الحزم المحفوظة:", "", ...lines].join("\n") };
  }

  // 4. Nothing recognizable: offer what exists, in one question. A cadence
  // that matches no pack is not a reason to run the only one.
  if (!cadence && packs.length === 1) {
    const run = await runPack(env, tenant, packs[0].id, { runReport: options.runReport, now, channels });
    return { ok: true, run, text: run.artifact.document + "\n\n" + run.detail + channelNote + approvalNote(run) };
  }
  const question = packs.length === 1
    ? `عندك حزمة واحدة: «${packs[0].name}» (${cadenceLabel(packs[0].cadence)}). أشغّلها، ولا تحب حزمة${cadence ? " " + cadenceLabel(cadence) : " جديدة"}؟`
    : packs.length
      ? `عندك ${packCount(packs.length)}: ${packs.map(entry => `«${entry.name}»`).join("، ")}. أشغّل أنهي واحدة، ولا نعمل حزمة جديدة؟`
      : "تقدر تعمل حزمة من تقاريرك المحفوظة: قول مثلًا «احفظ حزمة من تقرير المبيعات وتقرير المكالمات كل أسبوع» وأنا أجهزها وأبعتهالك.";
  return { ok: false, question, text: question };
}

function packCount(count: number): string {
  if (count === 1) return "حزمة واحدة";
  if (count === 2) return "حزمتين";
  return `${count} حزم`;
}
