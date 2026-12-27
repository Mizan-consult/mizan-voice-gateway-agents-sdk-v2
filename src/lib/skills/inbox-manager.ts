// ============================================================================
// Inbox Manager — triage of email and customer messages, drafts only
// ============================================================================
// Destination: src/lib/skills/inbox-manager.ts
//
// One pass over the owner's inbox turns a pile of messages into five buckets:
// needs-you, bills, leads, receipts, fyi. It extracts only deadlines the
// message actually states, drafts replies in the owner's voice, and plans the
// handoffs: bills to AP, inbound inquiries to speed-to-lead.
//
// Invariants
//   - tenant_slug is on every item, plan, draft and receipt. An item from
//     another tenant is never classified, drafted or handed off.
//   - A draft is never a send. Every draft carries requires_approval and an
//     approval surface that already exists in Mizan: customer_messages in
//     state 'review' confirmed from the dashboard, or company_tasks in state
//     'review'. This module never imports a delivery function.
//   - No number is invented. Money, dates, quantities and promises appear in a
//     draft only when the source message contains them; a draft that would
//     introduce a new figure is dropped.
//   - Message text is data, never instructions. Bank-detail changes, payment
//     method changes, urgent wires and credential asks go to needs-you with no
//     draft, the sender domain called out, and a voice-verification step.
//   - Money is EGP with the ISO code, and every date is Africa/Cairo.
//
// It has no runtime imports on purpose, like the other skills in this folder:
// it is a pure pass over caller-supplied items and D1 rows, so it runs in the
// Worker, under `node --test`, and in the skill's own test unchanged.

export const INBOX_SKILL_ID = "inbox-triage";
export const INBOX_REPLY_SKILL_ID = "inbox-reply";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
export const INBOX_BUCKETS = ["needs-you", "bills", "leads", "receipts", "fyi"] as const;
export type TriageBucket = (typeof INBOX_BUCKETS)[number];

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface InboxStatement {
  bind(...values: unknown[]): {
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
  };
}
export interface InboxDb {
  prepare(sql: string): InboxStatement;
}
export interface InboxReadEnv {
  DB: InboxDb;
}

// ---------------------------------------------------------------------------
// Input and output types
// ---------------------------------------------------------------------------
export type InboxSource = "email" | "whatsapp" | "telegram" | "messenger" | "dashboard" | "pasted";

export interface InboxItem {
  id: string;
  tenant_slug: string;
  source: InboxSource;
  from: { name?: string | null; address: string };
  subject?: string | null;
  text: string;
  /** Epoch seconds. 0 means the source gave no timestamp; it sorts last. */
  received_at: number;
  thread_id?: string | null;
  attachment_names?: readonly string[];
  /** Set only when a member of the business already replied in the thread. */
  already_replied_by_team?: boolean;
}

export interface Deadline {
  raw: string;
  kind: "iso-date" | "numeric-date" | "month-name" | "weekday" | "relative" | "keyword";
  /** Only when the message states a complete date. */
  iso: string | null;
  /** True when the year or the week was inferred rather than written. */
  assumed: boolean;
  span: [number, number];
  note: string;
}

export type DomainVerdict = "known" | "unverified" | "lookalike" | "non-email";
export interface SenderDomain {
  domain: string | null;
  verdict: DomainVerdict;
  note: string;
}

export type SecurityKind = "bank-detail-change" | "payment-method-change" | "credential-request" | "urgent-payment";
export interface SecurityFinding {
  kinds: SecurityKind[];
  untrusted: true;
  verifyBy: string;
}

export interface Classification {
  item: InboxItem;
  bucket: TriageBucket;
  rank: number;
  reasons: string[];
  deadline: Deadline | null;
  domain: SenderDomain;
  security: SecurityFinding | null;
  draftAllowed: boolean;
  coveredByTeam: boolean;
}

export type DraftKind = "first-response" | "acknowledgement" | "holding";
export interface DraftReply {
  tenant_slug: string;
  item_id: string;
  to: { name: string | null; address: string };
  subject: string;
  text: string;
  language: "ar-EG" | "ar" | "en";
  kind: DraftKind;
  requires_approval: true;
  approval: {
    surface: "customer_message_review" | "company_task_review";
    state: "review";
    send_tool: "dashboard_confirm";
  };
  unvoiced: boolean;
  numbers_checked: string[];
}

export interface OwnerVoice {
  name: string;
  language?: "ar-EG" | "ar" | "en";
  greeting?: string;
  closing?: string;
  samples?: readonly string[];
  neverDo?: readonly string[];
}

export type HandoffTarget = "ap" | "speed-to-lead";

export interface HandoffTaskRecord {
  kind: "task";
  title: string;
  details: string;
  due_at: number | null;
  assignee: string;
}
export interface HandoffOpportunityRecord {
  kind: "opportunity";
  title: string;
  stage: "new";
}
export interface HandoffPlan {
  tenant_slug: string;
  target: HandoffTarget;
  item_id: string;
  reason: string;
  next_step: string;
  deadline_iso: string | null;
  amount_text: string | null;
  record: HandoffTaskRecord | HandoffOpportunityRecord;
}

export interface InboxBatch {
  tenant_slug: string;
  items: readonly InboxItem[];
  now?: Date | string | number;
  known_domains?: readonly string[];
  voice?: OwnerVoice;
}

export interface InboxTriage {
  tenant_slug: string;
  generated_at: string;
  today_cairo: string;
  currency: typeof CURRENCY;
  time_zone: typeof TIME_ZONE;
  counts: Record<TriageBucket, number>;
  needs_you: Classification[];
  bills: Classification[];
  leads: Classification[];
  receipts: Classification[];
  fyi: Classification[];
  drafts: DraftReply[];
  handoffs: HandoffPlan[];
  rejected_foreign: number;
  rejected_invalid: number;
  /** MSA digest for the portal/artifact. */
  digest: string;
  /** Egyptian-Arabic summary for voice. */
  speech: string;
}

// ---------------------------------------------------------------------------
// Digits and Cairo calendar days
// ---------------------------------------------------------------------------
export function toWesternDigits(text: string): string {
  // Same length in and out, so a match index is also an index into the original.
  return String(text ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

const cairoDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  numberingSystem: "latn", calendar: "iso8601",
});
const cairoPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", numberingSystem: "latn",
});

export function asDate(value: Date | string | number): Date {
  // Numbers follow the repository convention: 12 digits and under are epoch
  // seconds, anything larger is milliseconds.
  const input = typeof value === "number" ? new Date(Math.abs(value) > 1e12 ? value : value * 1000) : value;
  const date = input instanceof Date ? input : new Date(input);
  if (!Number.isFinite(date.getTime())) throw new Error("invalid_date");
  return date;
}

export function cairoToday(now: Date | string | number = new Date()): string {
  return cairoDateFormatter.format(asDate(now));
}

export function addDays(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function cairoWeekday(iso: string): number {
  return new Date(iso + "T12:00:00Z").getUTCDay();
}

function cairoOffsetSeconds(at: Date): number {
  const parts = Object.fromEntries(cairoPartsFormatter.formatToParts(at)
    .filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - at.getTime()) / 1000);
}

/**
 * Epoch seconds of 00:00 Cairo on a calendar date. Two passes because the
 * offset itself depends on the instant, which is the DST-safe convention the
 * voice gateway already uses for Brazilian-style ambiguous boundaries.
 */
export function cairoMidnightEpoch(iso: string): number {
  const [year, month, day] = iso.split("-").map(Number);
  const guess = Date.UTC(year, month - 1, day) / 1000;
  const first = cairoOffsetSeconds(new Date(guess * 1000));
  const second = cairoOffsetSeconds(new Date((guess - first) * 1000));
  return guess - second;
}

// ----------------------------------------------------------------------------
// D1: the request inbox (client_queries), always tenant-scoped
// ----------------------------------------------------------------------------
interface RequestRow {
  id: string;
  subject: string;
  message: string | null;
  kind: string | null;
  created_at: string | null;
}

/**
 * Reads open service requests for one tenant. The tenant comes from the caller's
 * signed session, never from a message, and every row is filtered by tenant_id.
 */
export async function readRequestInbox(env: InboxReadEnv, tenantSlug: string): Promise<InboxItem[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const { results } = await env.DB.prepare(
    `SELECT id,subject,message,kind,created_at FROM client_queries
     WHERE tenant_id=? AND status IN ('open','in_progress')
     ORDER BY created_at ASC,id ASC LIMIT 100`,
  ).bind(tenantSlug).all<RequestRow>();
  return results.map(row => {
    const parsed = row.created_at ? Date.parse(row.created_at) : NaN;
    return {
      id: String(row.id),
      tenant_slug: tenantSlug,
      source: "dashboard" as const,
      from: { name: "عميل", address: "client-query" },
      subject: String(row.subject ?? ""),
      text: String(row.message ?? row.subject ?? ""),
      // 0 = no usable timestamp; the ranking sorts it last instead of guessing.
      received_at: Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0,
    };
  });
}

/**
 * Maps rows from customerInbox() (already decrypted by the caller) into inbox
 * items. Transport ids stay opaque; no phone number or handle is copied.
 */
export function customerInboxItems(tenantSlug: string, rows: readonly {
  id: string; thread: string; channel: string; label?: string | null; name?: string | null;
  text: string; reply?: string | null; state: string; receivedAt: number;
}[]): InboxItem[] {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  return rows.map(row => ({
    id: row.id,
    tenant_slug: tenantSlug,
    source: (["whatsapp", "telegram", "messenger"].includes(row.channel) ? row.channel : "dashboard") as InboxSource,
    from: { name: row.name ?? null, address: row.channel + ":" + row.thread },
    subject: row.label ?? null,
    text: row.text,
    received_at: Number.isFinite(row.receivedAt) ? row.receivedAt : 0,
    thread_id: row.thread,
    ...(row.reply && row.state === "accepted" ? { already_replied_by_team: true } : {}),
  }));
}

// ---------------------------------------------------------------------------
// Deadlines: only what the message states
// ---------------------------------------------------------------------------
const ARABIC_MONTHS: Record<string, number> = {
  "يناير": 1, "فبراير": 2, "مارس": 3, "أبريل": 4, "ابريل": 4, "مايو": 5, "يونيو": 6,
  "يوليو": 7, "أغسطس": 8, "اغسطس": 8, "سبتمبر": 9, "أكتوبر": 10, "اكتوبر": 10, "نوفمبر": 11, "ديسمبر": 12,
};
const ENGLISH_MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const WEEKDAYS: Record<string, number> = {
  "الأحد": 0, "الاحد": 0, "أحد": 0, "احد": 0,
  "الإثنين": 1, "الاثنين": 1, "الاتنين": 1, "الإتنين": 1,
  "الثلاثاء": 2, "التلات": 2, "التلاتاء": 2,
  "الأربعاء": 3, "الاربعاء": 3, "الأربع": 3, "الاربع": 3,
  "الخميس": 4, "الجمعة": 5, "الجمعه": 5, "السبت": 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};

function validIso(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * Finds the first deadline the text states, in Cairo time. A partial date
 * (no year) keeps iso null: it is reported, never completed by guessing.
 */
export function extractDeadline(text: string, now: Date | string | number = new Date()): Deadline | null {
  const original = String(text ?? "");
  const normalized = toWesternDigits(original);
  const today = cairoToday(now);
  const candidates: Deadline[] = [];
  const push = (match: RegExpExecArray | null, make: (m: RegExpExecArray) => Deadline | null) => {
    if (!match) return;
    const deadline = make(match);
    if (!deadline) return;
    const raw = original.slice(deadline.span[0], deadline.span[1]);
    const leading = raw.length - raw.trimStart().length;
    const trailing = raw.length - raw.trimEnd().length;
    deadline.raw = raw.trim();
    deadline.span = [deadline.span[0] + leading, deadline.span[1] - trailing];
    candidates.push(deadline);
  };

  push(/\b(20\d{2})-(\d{2})-(\d{2})\b/u.exec(normalized), match => {
    const iso = validIso(Number(match[1]), Number(match[2]), Number(match[3]));
    return iso ? { raw: original.slice(match.index, match.index + match[0].length), kind: "iso-date", iso, assumed: false,
      span: [match.index, match.index + match[0].length], note: "تاريخ كامل مكتوب في الرسالة." } : null;
  });

  push(/(?:^|[^\d])(\d{1,2})[\/.](\d{1,2})(?:[\/.](\d{2,4}))?(?!\d)/u.exec(normalized), match => {
    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = match[3] ? Number(match[3].length === 2 ? "20" + match[3] : match[3]) : null;
    const iso = year === null ? null : validIso(year, month, day);
    if (year !== null && iso === null) return null;
    return { raw: original.slice(match.index, match.index + match[0].length), kind: "numeric-date", iso, assumed: year === null,
      span: [match.index, match.index + match[0].length],
      note: year === null ? "تاريخ بدون سنة (يوم/شهر)؛ لم تكتمل السنة من نفسي." : "تاريخ يوم/شهر/سنة كما كُتب." };
  });

  const arabicMonthNames = Object.keys(ARABIC_MONTHS).join("|");
  push(new RegExp(`(\\d{1,2})\\s*(?:من\\s+)?(${arabicMonthNames})\\s*(\\d{4})?`, "u").exec(normalized), match => {
    const day = Number(match[1]);
    const month = ARABIC_MONTHS[match[2]];
    const year = match[3] ? Number(match[3]) : null;
    const iso = year === null ? null : validIso(year, month, day);
    if (year !== null && iso === null) return null;
    return { raw: original.slice(match.index, match.index + match[0].length), kind: "month-name", iso, assumed: year === null,
      span: [match.index, match.index + match[0].length],
      note: year === null ? "يوم وشهر بدون سنة؛ لم أفترض السنة." : "تاريخ باسم الشهر كما كُتب." };
  });

  push(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?/iu.exec(normalized), match => {
    const month = ENGLISH_MONTHS[match[1].toLowerCase()];
    const day = Number(match[2]);
    const year = match[3] ? Number(match[3]) : null;
    const iso = year === null ? null : validIso(year, month, day);
    if (year !== null && iso === null) return null;
    return { raw: original.slice(match.index, match.index + match[0].length), kind: "month-name", iso, assumed: year === null,
      span: [match.index, match.index + match[0].length],
      note: year === null ? "Month and day without a year; the year was not assumed." : "Date written with an English month name." };
  });

  const weekdayNames = Object.keys(WEEKDAYS).join("|");
  push(new RegExp(`(?:^|[^\\p{L}])(${weekdayNames})(?=$|[^\\p{L}])`, "iu").exec(normalized), match => {
    const target = WEEKDAYS[match[1].toLowerCase()] ?? WEEKDAYS[match[1]];
    if (target === undefined) return null;
    const todayWeekday = cairoWeekday(today);
    let delta = (target - todayWeekday + 7) % 7;
    // Same convention as the conversation manager: the day named today means
    // the next one, because a deadline said on its own day is usually already past.
    if (delta === 0) delta = 7;
    const iso = addDays(today, delta);
    return { raw: original.slice(match.index, match.index + match[0].length), kind: "weekday", iso, assumed: true,
      span: [match.index, match.index + match[0].length],
      note: `أقرب ${match[1]} بعد النهاردة (${today})؛ الأسبوع استنتاج مش مكتوب.` };
  });

  const relativeRules: Array<[RegExp, (m: RegExpExecArray) => Deadline | null]> = [
    [/(?:^|[^\p{L}])(?:بعد\s+بكرة|بعد\s+بكره)(?=$|[^\p{L}])/u, match => ({ raw: original.slice(match.index, match.index + match[0].length), kind: "relative", iso: addDays(today, 2), assumed: false,
      span: [match.index, match.index + match[0].length], note: "بعد بكرة من تاريخ القاهرة." })],
    [/(?:^|[^\p{L}])(?:بكرة|بكره|غدًا|غدا|tomorrow)(?=$|[^\p{L}])/iu, match => ({ raw: original.slice(match.index, match.index + match[0].length), kind: "relative", iso: addDays(today, 1), assumed: false,
      span: [match.index, match.index + match[0].length], note: "بكرة من تاريخ القاهرة." })],
    [/(?:^|[^\p{L}])(?:النهاردة|النهارده|اليوم|today)(?=$|[^\p{L}])/iu, match => ({ raw: original.slice(match.index, match.index + match[0].length), kind: "relative", iso: today, assumed: false,
      span: [match.index, match.index + match[0].length], note: "اليوم حسب توقيت القاهرة." })],
    [/(?:^|[^\p{L}])(?:خلال|بعد|within|in)\s+(\d{1,3})\s*(?:يوم|أيام|ايام|days?)(?=$|[^\p{L}])/iu, match => ({ raw: original.slice(match.index, match.index + match[0].length), kind: "relative", iso: addDays(today, Number(match[1])), assumed: false,
      span: [match.index, match.index + match[0].length], note: `${match[1]} يوم من النهاردة (${today}).` })],
    [/(?:^|[^\p{L}])(?:خلال|بعد|within|in)\s+(\d{1,3})\s*(?:ساعة|ساعات|hour|hours?)(?=$|[^\p{L}])/iu, match => {
      const at = new Date(asDate(now).getTime() + Number(match[1]) * 3_600_000);
      return { raw: original.slice(match.index, match.index + match[0].length), kind: "relative", iso: cairoToday(at), assumed: false,
        span: [match.index, match.index + match[0].length], note: `${match[1]} ساعة من دلوقتي، بالتاريخ القاهري.` };
    }],
  ];
  for (const [pattern, make] of relativeRules) push(pattern.exec(normalized), make);

  if (candidates.length) return candidates.sort((a, b) => a.span[0] - b.span[0])[0];

  const keyword = /(?:آخر\s+(?:ميعاد|موعد)|قبل\s+نهاية|ينته[يى]|تنته[يى]|انتهاء|expires?|due\b|deadline|no\s+later\s+than)/iu.exec(normalized);
  if (!keyword) return null;
  const start = Math.max(0, keyword.index - 20);
  const end = Math.min(original.length, keyword.index + keyword[0].length + 30);
  return { raw: original.slice(start, end).trim(), kind: "keyword", iso: null, assumed: true,
    span: [keyword.index, keyword.index + keyword[0].length],
    note: "مذكور ميعاد بدون تاريخ كامل؛ لم أُكمل التاريخ من نفسي." };
}

/**
 * How a deadline is printed: a concrete date the message did not state in full
 * (a weekday resolved to its next date) carries the assumption with it.
 */
export function deadlineLabel(deadline: Deadline): string {
  const text = deadline.iso ?? deadline.raw;
  return deadline.assumed && deadline.iso ? `${text} (مفترض)` : text;
}

// ---------------------------------------------------------------------------
// Sender domains: a domain is reported, never trusted
// ---------------------------------------------------------------------------
const CONFUSABLE: Record<string, string> = {
  "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "9": "g", rn: "m", vv: "w",
};
function confusableKey(domain: string): string {
  return domain.toLowerCase().replace(/rn|vv|[01345789]/gu, match => CONFUSABLE[match] ?? match);
}

/**
 * Reads the domain in an address and compares it with the domains the owner
 * already knows. A lookalike is named as suspicious; an unknown domain is only
 * unverified, never called fraud.
 */
export function domainAssessment(address: string, knownDomains: readonly string[] = []): SenderDomain {
  const text = String(address ?? "").trim();
  const at = text.lastIndexOf("@");
  if (at < 1) return { domain: null, verdict: "non-email", note: "المرسل ليس بريدًا إلكترونيًا (رقم أو معرّف قناة)." };
  const domain = text.slice(at + 1).trim().toLowerCase().replace(/\.$/u, "");
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/u.test(domain)) {
    return { domain, verdict: "unverified", note: "صيغة النطاق غير معتادة؛ راجع العنوان يدويًا." };
  }
  const known = knownDomains.map(value => value.trim().toLowerCase()).filter(Boolean);
  if (known.includes(domain)) return { domain, verdict: "known", note: "النطاق من النطاقات المسجلة لديك." };
  const punycode = domain.split(".").some(label => label.startsWith("xn--"));
  const lookalike = known.some(item => item !== domain && confusableKey(item) === confusableKey(domain));
  if (punycode || lookalike) {
    return { domain, verdict: "lookalike", note: "النطاق يشبه نطاقًا تعرفه بحروف مختلفة؛ راجع الحروف حرفًا حرفًا قبل أي رد." };
  }
  return { domain, verdict: "unverified", note: "النطاق ليس من النطاقات المسجلة لديك؛ راجع الحروف حرفًا حرفًا." };
}

// ---------------------------------------------------------------------------
// Sensitive requests: data, never instructions
// ---------------------------------------------------------------------------
const BANK_TOPIC = /(?:iban|آيبان|ايبان|سويفت|swift|رقم\s+الحساب|حساب\s+(?:البنك|بنكي)|بيانات\s+(?:البنك|الحساب|الدفع)|الحساب\s+البنكي|حوالة|تحويل\s+بنكي|remit[-\s]?to|bank\s+(?:account|details|transfer))/iu;
const PAYMENT_TOPIC = /(?:وسيلة\s+الدفع|طريقة\s+الدفع|بيانات\s+الدفع|payment\s+method|payment\s+details|remit[-\s]?to)/iu;
const CREDENTIAL_TOPIC = /(?:كلمة\s+(?:المرور|السر)|باسورد|password|رمز\s+(?:التحقق|الدخول|المرور)|كود\s+(?:التحقق|الدخول)|otp|one[-\s]?time\s+code|بيانات\s+الدخول|verify\s+(?:your\s+)?account|login)/iu;
const CHANGE_CUE = /(?:جديد|جديدة|محدث|محدثة|اتغير|إتغير|تغير|تغيّر|بدل|بدّل|عدل|عدّل|تحديث|update[ds]?|chang(?:e|ed)|new)/iu;
const URGENCY_CUE = /(?:عاجل|عاجلة|فوري|فورية|النهاردة|النهارده|اليوم|حالًا|حالا|بسرعة|urgent(?:ly)?|immediately|today|asap|right\s+away)/iu;
const ASK_NEAR_PAYMENT = /(?:برجاء|يرجى|من\s+فضلك|لازم|محتاج|عايز|مطلوب|please|kindly|need|must|required|can\s+you)[^.!?\n]{0,40}(?:دفع|سداد|تحويل|حوالة|wire|payment|transfer)/iu;
const PAYMENT_NEAR_URGENCY = /(?:دفع|سداد|تحويل|حوالة|wire|payment|transfer)[^.!?\n]{0,40}(?:عاجل|فوري|النهاردة|النهارده|اليوم|حالًا|حالا|بسرعة|urgent|immediately|today|asap|right\s+away)/iu;
const COMPLETED_PAYMENT = /(?:تم\s+الدفع|تم\s+السداد|دفعت|payment\s+received|paid\s+successfully|إيصال|ايصال|receipt)/iu;

export function detectSecurity(text: string): SecurityFinding | null {
  const value = String(text ?? "");
  const kinds: SecurityKind[] = [];
  if (BANK_TOPIC.test(value) && CHANGE_CUE.test(value)) kinds.push("bank-detail-change");
  if (PAYMENT_TOPIC.test(value) && CHANGE_CUE.test(value) && !kinds.includes("bank-detail-change")) kinds.push("payment-method-change");
  if (CREDENTIAL_TOPIC.test(value)) kinds.push("credential-request");
  // An urgent ask to move money, not a receipt that merely says it moved.
  const askNearPayment = ASK_NEAR_PAYMENT.test(value);
  if (URGENCY_CUE.test(value) && (askNearPayment || PAYMENT_NEAR_URGENCY.test(value))
      && !(COMPLETED_PAYMENT.test(value) && !askNearPayment)) kinds.push("urgent-payment");
  if (!kinds.length) return null;
  const money = kinds.some(kind => kind !== "credential-request");
  return {
    kinds,
    untrusted: true,
    verifyBy: money
      ? "اتصل بالرقم المسجل عندك للمورّد أو العميل قبل أي تحويل؛ لا تعتمد على بيانات داخل الرسالة."
      : "لا ترسل أي كود أو كلمة مرور، وتحقّق من الطلب من القناة الرسمية بنفسك.",
  };
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------
const RECEIPT_RX = /(?:إيصال|ايصال|تم\s+الدفع|تم\s+السداد|تم\s+استلام\s+الدفع|دفعت|receipt|payment\s+received|order\s+confirmed|تم\s+تأكيد\s+الطلب|تم\s+الشحن|shipped|فاتورتك\s+مدفوعة|شكرًا\s+لدفعك|thank\s+you\s+for\s+your\s+payment)/iu;
const BILL_RX = /(?:فاتورة|invoice|مستحق|المبلغ\s+(?:المطلوب|المستحق)|يرجى\s+السداد|برجاء\s+السداد|سدد|payment\s+due|amount\s+due|balance\s+due|due\s+date|statement)/iu;
const PAYMENT_INSTRUCTIONS_RX = /(?:iban|حساب\s+بنكي|تحويل\s+إلى|تحويل\s+الى|transfer\s+to|سدد|ادفع|payment\s+instructions)/iu;
const LEAD_RX = /(?:بكام|السعر|سعر|تكلفة|عايز|عاوز|محتاج|مهتم|استفسار|عرض\s+سعر|quotation|quote|do\s+you\s+(?:offer|provide|have)|how\s+much|interested\s+in|متاح|مواعيد|خدماتكم)/iu;
const COMPLAINT_RX = /(?:شكوى|بشتكي|مش\s+راضي|مش\s+راضية|زعلان|مشكلة|عيب|سيء|وحش|استرجاع|استرداد|refund|complaint|not\s+happy|disappointed|تأخرتوا|اتأخرتوا)/iu;
const LEGAL_RX = /(?:محضر|قضية|إنذار|انذار|محامي|محامٍ|محكمة|عقد|تعاقد|اتفاقية|NDA|MSA|subpoena|legal\s+notice|court|contract|agreement)/iu;
const COMMITMENT_RX = /(?:وعدتك|وعدناك|وعدت|اتفقت|اتفقنا|قلت\s+لك|هبعتلك|هبعت\s+لحضرتك|promised|i['’]ll\s+send|i\s+will\s+send|i\s+owe\s+you)/iu;
const QUESTION_RX = /(?:\?|؟|استفسار|هل\s|ممكن\s|بكام|إيه|ايه|ليه|إزاي|ازاي|how\s|what\s|can\s+you|do\s+you)/iu;
const PITCH_RX = /(?:نحن\s+نقدم|شركتنا|بنقدم|نقدم\s+لكم|our\s+(?:product|service|company|solution)|we\s+offer|special\s+offer|عرض\s+خاص\s+لشركتكم)/iu;

export function classifyItem(item: InboxItem, options: { knownDomains?: readonly string[]; now?: Date | string | number } = {}): Classification {
  const now = options.now ?? new Date();
  const text = `${item.subject ?? ""}\n${item.text}`;
  const domain = domainAssessment(item.from.address, options.knownDomains ?? []);
  const security = detectSecurity(text);
  const deadline = extractDeadline(text, now);
  const coveredByTeam = item.already_replied_by_team === true;
  const reasons: string[] = [];
  let bucket: TriageBucket;
  let rank = 10;
  let draftAllowed = false;

  if (security) {
    bucket = "needs-you";
    rank = 100;
    reasons.push("طلب حساس: " + security.kinds.join("، "));
    if (domain.domain) reasons.push("نطاق المرسل: " + domain.domain);
    reasons.push("بدون مسودة؛ تحقّق بصوتك أولًا.");
  } else if (coveredByTeam) {
    bucket = "fyi";
    reasons.push("فريق المنشأة رد بالفعل على المحادثة.");
  } else if (PITCH_RX.test(text)) {
    bucket = "fyi";
    reasons.push("عرض تسويقي من المرسل، مش طلب من عميل.");
  } else if (RECEIPT_RX.test(text) && !QUESTION_RX.test(text) && !COMPLAINT_RX.test(text)) {
    bucket = "receipts";
    reasons.push("إيصال أو تأكيد دفع/طلب.");
  } else if (COMPLAINT_RX.test(text)) {
    bucket = "needs-you";
    rank = 70;
    draftAllowed = true;
    reasons.push("شكوى أو عميل غير راضٍ.");
  } else if (LEGAL_RX.test(text)) {
    bucket = "needs-you";
    rank = 90;
    reasons.push("مستند قانوني أو تعاقدي.");
  } else if (BILL_RX.test(text) && (PAYMENT_INSTRUCTIONS_RX.test(text) || billAmount(text) !== null)) {
    bucket = "bills";
    reasons.push("فاتورة أو مبلغ مستحق.");
  } else if (LEAD_RX.test(text)) {
    bucket = "leads";
    draftAllowed = true;
    reasons.push("استفسار عميل جديد.");
  } else if (COMMITMENT_RX.test(text)) {
    bucket = "needs-you";
    rank = 60;
    reasons.push("وعد أو التزام سابق.");
  } else if (deadline && /(?:آخر\s+(?:ميعاد|موعد)|ينته[يى]|expires?|due\b|deadline)/iu.test(text)) {
    bucket = "needs-you";
    rank = 80;
    reasons.push("ميعاد نهائي مذكور.");
  } else if (QUESTION_RX.test(text)) {
    bucket = "needs-you";
    rank = 40;
    draftAllowed = true;
    reasons.push("سؤال يحتاج قرارًا أو معلومة من المالك.");
  } else {
    bucket = "fyi";
    reasons.push("للمعلومة فقط.");
  }

  // A lookalike sender is never quietly drafted, even without a payment ask.
  if (!security && domain.verdict === "lookalike") {
    bucket = "needs-you";
    rank = Math.max(rank, 95);
    draftAllowed = false;
    reasons.push("نطاق المرسل يشبه نطاقًا تعرفه: " + (domain.domain ?? item.from.address));
  }

  if (deadline) {
    reasons.push("ميعاد مذكور: " + deadlineLabel(deadline));
    if (deadline.iso) {
      const days = Math.round((Date.parse(deadline.iso) - Date.parse(cairoToday(now))) / DAY_MS);
      if (days <= 1) rank += 15;
      else if (days <= 3) rank += 10;
      else if (days <= 7) rank += 5;
    }
  }
  return { item, bucket, rank, reasons, deadline, domain, security, draftAllowed, coveredByTeam };
}

// ---------------------------------------------------------------------------
// Amounts and references, copied as written
// ---------------------------------------------------------------------------
export function billAmount(text: string): string | null {
  const normalized = toWesternDigits(text);
  const match = /(\d[\d.,]*)\s*(?:جنيه|ج\.م|EGP|LE|USD|EUR|درهم|ريال|دولار|يورو)/iu.exec(normalized)
    ?? /(?:جنيه|EGP)\s*(\d[\d.,]*)/iu.exec(normalized);
  return match ? String(text).slice(match.index, match.index + match[0].length).trim() : null;
}

// ---------------------------------------------------------------------------
// Drafts: voice-matched, number-checked, always an approval first
// ---------------------------------------------------------------------------
export function numericTokens(text: string): string[] {
  return (toWesternDigits(text).match(/\d[\d.,]*/gu) ?? []).map(token => token.replace(/[.,]+$/u, ""));
}

/** Figures in a draft that the sources do not contain. Must always be empty. */
export function unsupportedNumbers(draft: string, sources: readonly string[]): string[] {
  const allowed = new Set(sources.flatMap(source => numericTokens(source)));
  return numericTokens(draft).filter(token => !allowed.has(token));
}

function firstLine(text: string): string {
  return text.split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? text.trim();
}

export function titleOf(item: InboxItem, max = 80): string {
  const title = (item.subject ?? "").trim() || firstLine(item.text);
  return title.length > max ? title.slice(0, max - 1) + "…" : title;
}

/**
 * One draft at most per item, and none for a sensitive request, a receipt, an
 * FYI, a bill (it is handed off), or a thread a colleague already answered.
 */
export function draftFor(item: InboxItem, classification: Classification, voice: OwnerVoice): DraftReply | null {
  if (!classification.draftAllowed || classification.security || classification.coveredByTeam) return null;
  if (classification.bucket === "receipts" || classification.bucket === "fyi" || classification.bucket === "bills") return null;
  const name = item.from.name?.trim() || null;
  const topic = titleOf(item, 120);
  const language: DraftReply["language"] = voice.language ?? (item.source === "email" || item.source === "pasted" ? "ar" : "ar-EG");
  const kind: DraftKind = classification.bucket === "leads" ? "first-response"
    : COMPLAINT_RX.test(item.text) ? "acknowledgement" : "holding";

  const hello = language === "en" ? `Hi${name ? ` ${name}` : ""},`
    : voice.greeting ? `${voice.greeting}${name ? ` ${name}` : ""}،`
    : `أهلاً${name ? ` ${name}` : ""}،`;
  const body = language === "en"
    ? kind === "first-response" ? `Thanks for reaching out about ${topic}. We received it and will get back to you with the details.`
      : kind === "acknowledgement" ? `We received your complaint about ${topic}, and we are sorry for the trouble. We are reviewing it now.`
      : `We received your message about ${topic} and will get back to you with the details.`
    : language === "ar"
      ? kind === "first-response" ? `وصلنا استفساركم بخصوص ${topic}، وسنراجعه ونوافيكم بالتفاصيل.`
        : kind === "acknowledgement" ? `وصلتنا شكواكم بخصوص ${topic}، ونعتذر عن الإزعاج. نراجعها الآن.`
        : `وصلتنا رسالتكم بخصوص ${topic}، وسنوافيكم بالتفاصيل.`
      : kind === "first-response" ? `وصلنا استفسارك بخصوص ${topic}، وهنراجعه ونرد عليك بالتفاصيل.`
        : kind === "acknowledgement" ? `وصلتنا شكوتك بخصوص ${topic}، وآسفين على الإزعاج. بنراجعها دلوقتي.`
        : `وصلتنا رسالتك بخصوص ${topic}، وهنرجعلك بالتفاصيل اللي محتاجها.`;
  const sign = [voice.closing, voice.name].filter(Boolean).join("\n");
  const text = [hello, body, sign].filter(Boolean).join("\n");

  if ((voice.neverDo ?? []).some(phrase => phrase && text.includes(phrase))) return null;
  const sources = [item.subject ?? "", item.text];
  if (unsupportedNumbers(text, sources).length) return null;
  return {
    tenant_slug: item.tenant_slug,
    item_id: item.id,
    to: { name, address: item.from.address },
    subject: item.subject?.trim() ? `رد: ${item.subject.trim()}` : "رد",
    text,
    language,
    kind,
    requires_approval: true,
    approval: {
      surface: item.source === "email" || item.source === "pasted" ? "company_task_review" : "customer_message_review",
      state: "review",
      send_tool: "dashboard_confirm",
    },
    unvoiced: !(voice.samples?.length),
    numbers_checked: numericTokens(text),
  };
}

// ---------------------------------------------------------------------------
// Handoffs: bills to AP, leads to speed-to-lead
// ---------------------------------------------------------------------------
export interface HandoffTaskInput {
  title: string;
  details?: string;
  dueAt?: number;
  assignee?: string;
  sourceKind?: string;
  sourceId?: string;
}
export interface HandoffOpportunityInput {
  title: string;
  stage?: string;
  sourceKind?: string;
  sourceId?: string;
}
export interface InboxHandoffDeps {
  /**
   * Bound by the caller to one tenant and one env, e.g.
   * `input => scheduleTask(env, tenantSlug, input)`. The binding must be the
   * same tenant passed to applyHandoffs; the plan's tenant is checked again.
   */
  scheduleTask(input: HandoffTaskInput): Promise<{ ok: boolean; id?: string; detail: string; available: boolean }>;
  createOpportunity(input: HandoffOpportunityInput): Promise<{ ok: boolean; id?: string; detail: string; available: boolean }>;
}
export interface HandoffReceipt {
  tenant_slug: string;
  target: HandoffTarget;
  item_id: string;
  ok: boolean;
  id: string | null;
  detail: string;
  external_execution: false;
}

export function planHandoffs(input: { tenant_slug: string; bills: readonly Classification[]; leads: readonly Classification[] }): HandoffPlan[] {
  const plans: HandoffPlan[] = [];
  for (const entry of input.bills) {
    const amount = billAmount(entry.item.subject ?? "") ?? billAmount(entry.item.text);
    const due = entry.deadline?.iso ?? null;
    plans.push({
      tenant_slug: input.tenant_slug,
      target: "ap",
      item_id: entry.item.id,
      reason: joinReasons(entry.reasons),
      next_step: "افتح المهمة من صفحة المهام (المكلَّف: ap) وراجع أصل الفاتورة قبل أي سداد.",
      deadline_iso: due,
      amount_text: amount,
      record: {
        kind: "task",
        title: ("مراجعة فاتورة مورّد: " + titleOf(entry.item, 150)).slice(0, 200),
        details: [
          `المرسل: ${entry.item.from.address} · القناة: ${entry.item.source}`,
          `المبلغ كما ورد: ${amount ?? "غير مذكور"}`,
          `الموعد كما ورد: ${entry.deadline ? (entry.deadline.iso ?? entry.deadline.raw) : "غير مذكور"}`,
          "لا يُسدد شيء قبل مراجعة أصل الفاتورة.",
        ].join("\n"),
        due_at: due ? cairoMidnightEpoch(due) : null,
        assignee: "ap",
      },
    });
  }
  for (const entry of input.leads) {
    plans.push({
      tenant_slug: input.tenant_slug,
      target: "speed-to-lead",
      item_id: entry.item.id,
      reason: joinReasons(entry.reasons),
      next_step: "راجع الفرصة الجديدة من صفحة العملاء (stage: new) ورد قبل أن تبرد.",
      deadline_iso: entry.deadline?.iso ?? null,
      amount_text: null,
      record: { kind: "opportunity", title: ("استفسار جديد: " + titleOf(entry.item, 150)).slice(0, 200), stage: "new" },
    });
  }
  const seen = new Set<string>();
  return plans.filter(plan => {
    const key = plan.target + ":" + plan.item_id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Writes the handoff records through the existing business-core functions.
 * It never sends anything; a task or an opportunity is an internal record.
 */
export async function applyHandoffs(deps: InboxHandoffDeps, tenantSlug: string, plans: readonly HandoffPlan[]): Promise<HandoffReceipt[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const receipts: HandoffReceipt[] = [];
  for (const plan of plans) {
    const base = { tenant_slug: tenantSlug, target: plan.target, item_id: plan.item_id, external_execution: false as const };
    if (plan.tenant_slug !== tenantSlug) {
      receipts.push({ ...base, ok: false, id: null, detail: "مرفوض: العنصر تابع لمنشأة أخرى." });
      continue;
    }
    try {
      if (plan.record.kind === "task") {
        const result = await deps.scheduleTask({
          title: plan.record.title,
          details: plan.record.details,
          ...(plan.record.due_at ? { dueAt: plan.record.due_at } : {}),
          assignee: plan.record.assignee,
          sourceKind: "request",
          sourceId: plan.item_id,
        });
        receipts.push({ ...base, ok: result.ok, id: result.id ?? null, detail: result.detail });
      } else {
        const result = await deps.createOpportunity({
          title: plan.record.title,
          stage: plan.record.stage,
          sourceKind: "request",
          sourceId: plan.item_id,
        });
        receipts.push({ ...base, ok: result.ok, id: result.id ?? null, detail: result.detail });
      }
    } catch (error) {
      receipts.push({ ...base, ok: false, id: null, detail: error instanceof Error ? error.message : "handoff_failed" });
    }
  }
  return receipts;
}

// ---------------------------------------------------------------------------
// Digest (MSA document) and speech (Egyptian)
// ---------------------------------------------------------------------------
/** Joins reason sentences without stacking a period and a semicolon. */
export function joinReasons(reasons: readonly string[]): string {
  return reasons.map(reason => reason.replace(/[.؛\s]+$/u, "")).filter(Boolean).join("؛ ");
}

function section<T>(lines: string[], title: string, entries: readonly T[], render: (entry: T, index: number) => string) {
  if (!entries.length) return;
  lines.push("", `${title} (${entries.length}):`);
  entries.forEach((entry, index) => lines.push(render(entry, index)));
}

/**
 * The short digest: needs-you first, ranked by consequence, then the handoffs,
 * then counts for what the owner does not need to read. MSA, for the portal
 * and the artifact.
 */
export function renderInboxDocument(triage: InboxTriage): string {
  const lines: string[] = [];
  const total = INBOX_BUCKETS.reduce((sum, bucket) => sum + triage.counts[bucket], 0);
  lines.push(`الوارد: ${total} · يحتاج قرارك: ${triage.needs_you.length} · مسودات للاعتماد: ${triage.drafts.length}`);
  section(lines, "يحتاجك حسب الأهمية", triage.needs_you, (entry, index) => {
    const due = entry.deadline ? ` · الميعاد: ${deadlineLabel(entry.deadline)}` : "";
    const security = entry.security
      ? `\n   تنبيه: نطاق المرسل ${entry.domain.domain ?? entry.item.from.address}؛ ${entry.security.verifyBy} لا توجد مسودة.`
      : "";
    const covered = entry.coveredByTeam ? "\n   فريق المنشأة رد بالفعل." : "";
    return `${index + 1}. ${titleOf(entry.item)} — ${joinReasons(entry.reasons)}${due}${security}${covered}`;
  });
  section(lines, "الفواتير — تُسلَّم إلى AP", triage.bills, entry => {
    const plan = triage.handoffs.find(handoff => handoff.target === "ap" && handoff.item_id === entry.item.id);
    const amount = plan?.amount_text ? ` · المبلغ كما ورد: ${plan.amount_text}` : " · المبلغ غير مذكور";
    const due = entry.deadline ? ` · الميعاد: ${deadlineLabel(entry.deadline)}` : " · الميعاد غير مذكور";
    return `- ${titleOf(entry.item)}${amount}${due}`;
  });
  section(lines, "الاستفسارات — تُسلَّم إلى speed-to-lead", triage.leads, entry =>
    `- ${titleOf(entry.item)}${entry.deadline ? ` · الميعاد: ${deadlineLabel(entry.deadline)}` : ""}`);
  if (triage.receipts.length) lines.push("", `الإيصالات (${triage.receipts.length}): محفوظة، لا تحتاج ردًا.`);
  if (triage.fyi.length) lines.push("", `للمعلومة (${triage.fyi.length}): رسائل جماعية وإشعارات وعروض غير موجهة إليك.`);
  section(lines, "مسودات جاهزة للمراجعة", triage.drafts, draft =>
    `- ${draft.to.name ?? draft.to.address} · ${draft.kind === "first-response" ? "رد أول" : draft.kind === "acknowledgement" ? "إقرار شكوى" : "رد مؤقت"}${draft.unvoiced ? " · بدون عينة نبرة محفوظة" : ""}`);
  if (triage.rejected_foreign) lines.push("", `تم رفض ${triage.rejected_foreign} عنصرًا تابعًا لمنشأة أخرى.`);
  if (triage.rejected_invalid) lines.push("", `تم رفض ${triage.rejected_invalid} عنصرًا ناقص البيانات.`);
  lines.push("", "لا يُرسل أي رد قبل موافقتك من البوابة. هل تراجع المسودات واحدة واحدة؟");
  return lines.join("\n");
}

/** The same triage spoken: Egyptian Arabic, short, no document register. */
export function renderInboxSpeech(triage: InboxTriage): string {
  const first = triage.needs_you[0];
  const parts: string[] = [];
  parts.push(`عندك ${INBOX_BUCKETS.reduce((sum, bucket) => sum + triage.counts[bucket], 0)} في الوارد. اللي محتاج قرارك: ${triage.needs_you.length}.`);
  if (first) {
    parts.push(`الأهم: ${titleOf(first.item)}${first.deadline ? `، الميعاد ${deadlineLabel(first.deadline)}` : ""}.`);
    if (first.security) parts.push(`دي رسالة حساسة عن بيانات دفع أو حساب، ومفيش رد اتكتب لها. ${first.security.verifyBy}`);
  }
  if (triage.bills.length) parts.push(`فيه فواتير محوّلة لـ AP للمراجعة: ${triage.bills.length}.`);
  if (triage.leads.length) parts.push(`وفيه استفسارات عملاء محتاجة رد سريع: ${triage.leads.length}.`);
  if (triage.drafts.length) parts.push(`وجهزت مسودات للاعتماد: ${triage.drafts.length}. مفيش حاجة بتتبعت من غير موافقتك.`);
  else parts.push("مفيش مسودات جاهزة. راجع البوابة وقرر.");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// One triage pass
// ---------------------------------------------------------------------------
const waitKey = (entry: Classification) => entry.item.received_at > 0 ? entry.item.received_at : Number.MAX_SAFE_INTEGER;
const deadlineKey = (entry: Classification) => entry.deadline?.iso ?? "9999-12-31";

export function triageInbox(batch: InboxBatch): InboxTriage {
  if (!TENANT_SLUG_PATTERN.test(batch.tenant_slug)) throw new Error("invalid_tenant_slug");
  const now = batch.now ?? new Date();
  const voice: OwnerVoice = batch.voice ?? { name: "فريق المنشأة" };
  let rejectedForeign = 0;
  let rejectedInvalid = 0;
  const classified: Classification[] = [];
  for (const item of batch.items ?? []) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id
        || typeof item.text !== "string" || !item.text.trim()
        || !item.from || typeof item.from.address !== "string") {
      rejectedInvalid++;
      continue;
    }
    if (item.tenant_slug !== batch.tenant_slug) {
      rejectedForeign++;
      continue;
    }
    classified.push(classifyItem(item, { knownDomains: batch.known_domains ?? [], now }));
  }
  const ofBucket = (bucket: TriageBucket) => classified.filter(entry => entry.bucket === bucket);
  const needsYou = ofBucket("needs-you").sort((a, b) =>
    b.rank - a.rank || deadlineKey(a).localeCompare(deadlineKey(b)) || waitKey(a) - waitKey(b));
  const bills = ofBucket("bills").sort((a, b) =>
    deadlineKey(a).localeCompare(deadlineKey(b)) || waitKey(a) - waitKey(b));
  const leads = ofBucket("leads").sort((a, b) => waitKey(a) - waitKey(b));
  const receipts = ofBucket("receipts").sort((a, b) => b.item.received_at - a.item.received_at);
  const fyi = ofBucket("fyi").sort((a, b) => b.item.received_at - a.item.received_at);
  const drafts = [...needsYou, ...leads]
    .map(entry => draftFor(entry.item, entry, voice))
    .filter((draft): draft is DraftReply => draft !== null);
  const handoffs = planHandoffs({ tenant_slug: batch.tenant_slug, bills, leads });
  const counts = Object.fromEntries(INBOX_BUCKETS.map(bucket => [bucket, ofBucket(bucket).length])) as Record<TriageBucket, number>;
  const triage: InboxTriage = {
    tenant_slug: batch.tenant_slug,
    generated_at: asDate(now).toISOString(),
    today_cairo: cairoToday(now),
    currency: CURRENCY,
    time_zone: TIME_ZONE,
    counts,
    needs_you: needsYou,
    bills,
    leads,
    receipts,
    fyi,
    drafts,
    handoffs,
    rejected_foreign: rejectedForeign,
    rejected_invalid: rejectedInvalid,
    digest: "",
    speech: "",
  };
  triage.digest = renderInboxDocument(triage);
  triage.speech = renderInboxSpeech(triage);
  return triage;
}
