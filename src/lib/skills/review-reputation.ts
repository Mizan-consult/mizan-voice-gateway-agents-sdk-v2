// ============================================================================
// Review & Reputation — what customers say, answered in drafts, never posted
// ============================================================================
// Destination: src/lib/skills/review-reputation.ts
//
// One pass over pasted or exported reviews does four jobs:
//   1. ingest   pasted text, a CSV export, or reviews the caller already read;
//   2. picture  ratings per source, computed only from ratings that exist;
//   3. themes   recurring themes, each with verbatim quotes and their source;
//   4. act      an Arabic public reply draft per review, an internal escalation
//               for the ones that need the owner, a quiet-customer list, and
//               win-back drafts only inside an offer the owner authorized.
//
// Invariants
//   - tenant_slug is on every review, draft, escalation, customer and receipt.
//     A review from another tenant is never clustered, drafted or escalated.
//   - A rating is only what the source wrote. A review with no rating is
//     "غير متاح" and is never given a sentiment-derived star or average. No
//     average is ever blended across sources: Google's and Facebook's
//     reviewers are different populations.
//   - No number is invented. A reply or win-back may contain a figure only
//     when its source text contains it; a draft that would introduce one is
//     dropped instead of silently edited.
//   - No public reply is posted here, or anywhere in Mizan today: there is no
//     review-posting API in the repository. Every reply is a draft carrying
//     requires_approval and the existing company_tasks review surface. The
//     only writes this module plans are internal business_tasks (escalations),
//     through business-core's scheduleTask.
//   - A one-/two-star complaint is escalated internally first. Its public
//     draft, when one exists, apologizes for the specific thing, offers a real
//     route offline and never argues policy.
//   - Money is EGP with the ISO code; every date is Africa/Cairo.
//
// It has no runtime imports on purpose, like the other skills in this folder:
// a pure pass over caller-supplied reviews and customer records, so it runs in
// the Worker, under `node --test`, and in the skill's own test unchanged.

export const REVIEW_SKILL_ID = "review-reputation";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
/** The one word for a value the source did not give. */
export const UNAVAILABLE = "غير متاح";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
export const REVIEW_SOURCES = ["google", "facebook", "pasted", "other"] as const;
export type ReviewSource = (typeof REVIEW_SOURCES)[number];

const DAY_SECONDS = 86_400;

export const SOURCE_LABELS: Record<ReviewSource, string> = {
  google: "Google Business Profile",
  facebook: "فيسبوك",
  pasted: "نص ملصوق",
  other: "مصدر آخر",
};

// ---------------------------------------------------------------------------
// Input and output types
// ---------------------------------------------------------------------------
export interface RawReview {
  id: string;
  tenant_slug: string;
  source: ReviewSource;
  author?: string | null;
  text: string;
  /** 1..5 exactly as the source wrote it; null/absent when it wrote none. */
  rating?: number | null;
  /** Epoch seconds, or a date string the parser can read. */
  reviewed_at?: number | string | Date | null;
  /** Links a review to a customer record the caller already owns. */
  customer_ref?: string | null;
}

export type Sentiment = "positive" | "mixed" | "negative" | "unclear";

export interface ReviewRecord {
  id: string;
  tenant_slug: string;
  source: ReviewSource;
  author: string | null;
  text: string;
  rating: number | null;
  rating_label: string;
  reviewed_at: number | null;
  reviewed_on_cairo: string | null;
  sentiment: Sentiment;
  /** "rating" when a rating decided it, "text" when only words did. */
  sentiment_basis: "rating" | "text" | "none";
  themes: string[];
  /** The caller's customer link, when the review carried one. */
  customer_ref: string | null;
}

export interface SourceRating {
  source: ReviewSource;
  label: string;
  reviews: number;
  rated: number;
  unrated: number;
  /** Mean of the ratings that exist, one decimal, or null. */
  average: number | null;
  average_label: string;
}

export interface RatingPicture {
  sources: SourceRating[];
  /** Always null: averages are never combined across sources. */
  blended_average: null;
  blended_average_label: string;
  note: string;
}

export interface ThemeQuote {
  review_id: string;
  source: ReviewSource;
  source_label: string;
  rating_label: string;
  author: string | null;
  /** The customer's own words, never a paraphrase. */
  text: string;
}

export interface ThemeCluster {
  id: string;
  label: string;
  count: number;
  quotes: ThemeQuote[];
}

export interface ReplyApproval {
  surface: "company_task_review";
  state: "review";
  post_tool: "owner_confirms_in_dashboard";
}

export interface PublicReplyDraft {
  tenant_slug: string;
  review_id: string;
  source: ReviewSource;
  text: string;
  language: "ar" | "ar-EG";
  tone: "warm" | "apology" | "balanced" | "factual";
  kind: "thanks" | "acknowledgement" | "balanced";
  requires_approval: true;
  approval: ReplyApproval;
  numbers_checked: string[];
  posted: false;
}

export interface InternalFollowup {
  tenant_slug: string;
  review_id: string;
  priority: "high" | "normal";
  reason: string;
  assignee: string;
  task: {
    kind: "task";
    title: string;
    details: string;
    assignee: string;
    due_at: number | null;
  };
}

export interface CustomerOrder {
  /** Epoch seconds of the order/job/invoice. */
  at: number;
  /** Only when the record states it; never estimated. */
  amount_egp?: number | null;
}

export interface CustomerHistoryEntry {
  tenant_slug: string;
  customer_ref: string;
  name?: string | null;
  orders: readonly CustomerOrder[];
}

export interface QuietCustomer {
  tenant_slug: string;
  customer_ref: string;
  name: string | null;
  orders: number;
  normal_interval_days: number | null;
  current_gap_days: number;
  read: "quiet" | "gone";
  basis: "own-median" | "business-median-estimate";
  lifetime_egp: number | null;
  lifetime_label: string;
  negative_review: boolean;
  rank_reason: string;
}

export interface AuthorizedOffer {
  kind: "none" | "discount" | "free_service" | "call";
  /** The offer in the owner's words. Required for discount/free_service. */
  text?: string | null;
}

export interface WinBackDraft {
  tenant_slug: string;
  customer_ref: string;
  text: string;
  offer_kind: AuthorizedOffer["kind"];
  requires_approval: true;
  approval: { surface: "company_task_review"; state: "review"; send_tool: "owner_confirms_in_dashboard" };
  numbers_checked: string[];
}

export interface OwnerProfile {
  name?: string | null;
  business_name?: string | null;
  /** A phone number or other real route the owner is willing to publish. */
  contact?: string | null;
}

export interface ReviewBatch {
  tenant_slug: string;
  reviews: readonly RawReview[];
  customers?: readonly CustomerHistoryEntry[];
  now?: Date | string | number;
  owner?: OwnerProfile;
  /** Absent/null means the owner has not said what a win-back may offer. */
  authorized_offer?: AuthorizedOffer | null;
}

export interface SourcePull {
  source: ReviewSource;
  label: string;
  count: number;
  note: string;
}

export interface ReviewReport {
  tenant_slug: string;
  generated_at: string;
  today_cairo: string;
  currency: typeof CURRENCY;
  time_zone: typeof TIME_ZONE;
  reviews: ReviewRecord[];
  rating: RatingPicture;
  themes: ThemeCluster[];
  drafts: PublicReplyDraft[];
  escalations: InternalFollowup[];
  quiet_customers: QuietCustomer[];
  win_backs: WinBackDraft[];
  win_back_question: string | null;
  rejected_foreign: number;
  rejected_invalid: number;
  sources_pulled: SourcePull[];
  /** MSA document for the portal/artifact. */
  digest: string;
  /** Egyptian-Arabic summary for voice. */
  speech: string;
}

// ---------------------------------------------------------------------------
// Digits, EGP and Cairo calendar days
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
  // Repository convention: 12 digits and under are epoch seconds, more is ms.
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

function cairoOffsetSeconds(at: Date): number {
  const parts = Object.fromEntries(cairoPartsFormatter.formatToParts(at)
    .filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - at.getTime()) / 1000);
}

/** Epoch seconds of 00:00 Cairo on a calendar date (two passes, DST-safe). */
export function cairoMidnightEpoch(iso: string): number {
  const [year, month, day] = iso.split("-").map(Number);
  const guess = Date.UTC(year, month - 1, day) / 1000;
  const first = cairoOffsetSeconds(new Date(guess * 1000));
  const second = cairoOffsetSeconds(new Date((guess - first) * 1000));
  return guess - second;
}

export function formatEgp(amount: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(amount) + " " + CURRENCY;
}

function validIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

const ARABIC_MONTHS: Record<string, number> = {
  "يناير": 1, "فبراير": 2, "مارس": 3, "أبريل": 4, "ابريل": 4, "مايو": 5, "يونيو": 6,
  "يوليو": 7, "أغسطس": 8, "اغسطس": 8, "سبتمبر": 9, "أكتوبر": 10, "اكتوبر": 10, "نوفمبر": 11, "ديسمبر": 12,
};

/** A calendar date written as ISO, D/M/Y (Egypt's order) or day + Arabic month. */
export function parseReviewDate(value: string): string | null {
  const text = toWesternDigits(String(value ?? "")).trim();
  let match = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/u.exec(text);
  if (match) return validIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /(?:^|\D)(\d{1,2})[\/.-](\d{1,2})[\/.-](20\d{2}|\d{2})(?!\d)/u.exec(text);
  if (match) {
    const year = match[3].length === 2 ? Number("20" + match[3]) : Number(match[3]);
    return validIsoDate(year, Number(match[2]), Number(match[1]));
  }
  const months = Object.keys(ARABIC_MONTHS).join("|");
  match = new RegExp(`(\\d{1,2})\\s+(?:من\\s+)?(${months})\\s+(20\\d{2})`, "u").exec(text);
  if (match) return validIsoDate(Number(match[3]), ARABIC_MONTHS[match[2]], Number(match[1]));
  return null;
}

// ---------------------------------------------------------------------------
// Reading a rating: only what is written
// ---------------------------------------------------------------------------
/**
 * The rating a piece of text states, or null.
 * - a number 1..5 when the text carries stars or an explicit scale;
 * - null when the text says there is no rating;
 * - undefined when it says nothing about a rating at all.
 */
export function parseRating(value: string): number | null | undefined {
  const text = toWesternDigits(String(value ?? ""));
  if (/(?:بدون|من\s+غير|مفيش|لا\s+يوجد)\s*(?:تقييم|درجة|نجوم)|no\s*rating|unrated|not\s+rated|ن\/أ/iu.test(text)) return null;
  const filled = text.match(/[★⭐]/gu);
  if (filled) {
    const count = filled.length;
    return count >= 1 && count <= 5 ? count : null;
  }
  let match = /(?:^|\D)([1-5])\s*(?:من\s*5|\/5|نجوم|نجمة|نجمه|stars?)(?:\D|$)/iu.exec(text);
  if (match) return Number(match[1]);
  match = /(?:rating|تقييم|الدرجة|درجة)\s*[:=]?\s*([1-5])(?:\D|$)/iu.exec(text);
  if (match) return Number(match[1]);
  return undefined;
}

export function ratingLabel(rating: number | null): string {
  return rating === null ? UNAVAILABLE : `${rating} من 5`;
}

function cleanRating(value: unknown): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" && /^[1-5]$/u.test(value.trim()) ? Number(value) : NaN;
  return Number.isInteger(number) && number >= 1 && number <= 5 ? number : null;
}

// ---------------------------------------------------------------------------
// Parsing pasted text and CSV exports
// ---------------------------------------------------------------------------
export interface ParsedReviews {
  reviews: RawReview[];
  skipped: number;
}

function sourceFromText(value: string): ReviewSource | null {
  if (/facebook|فيسبوك|فيس\s*بوك|ميتا|\bmeta\b/iu.test(value)) return "facebook";
  if (/google|جوجل|خرائط|maps|business\s*profile|نشاطي\s+التجاري/iu.test(value)) return "google";
  if (/ملصوق|pasted|chat|محادثة/iu.test(value)) return "pasted";
  return null;
}

function splitDelimited(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') { cell += '"'; index++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === delimiter) { cells.push(cell); cell = ""; }
    else cell += char;
  }
  cells.push(cell);
  return cells;
}

function parseReviewCsv(text: string, tenantSlug: string): ParsedReviews | null {
  const lines = text.split("\n").filter(line => line.trim());
  if (lines.length < 2) return null;
  const delimiter = lines[0].includes("\t") ? "\t" : lines[0].includes(",") ? "," : null;
  if (!delimiter) return null;
  const header = splitDelimited(lines[0], delimiter).map(cell => cell.trim().toLowerCase());
  // Exact header names first, so "Reviewer" never reads as the "review" text column.
  const column = (...names: string[]) => {
    const exact = header.findIndex(cell => names.includes(cell));
    return exact >= 0 ? exact : header.findIndex(cell => names.some(name => cell.includes(name)));
  };
  const textCol = column("comment", "review text", "review", "text", "نص", "تعليق", "مراجعة");
  const ratingCol = column("rating", "stars", "star", "score", "درجة", "نجوم", "تقييم");
  if (textCol < 0 || ratingCol < 0) return null;
  const authorCol = column("reviewer", "author", "name", "اسم", "المراجع");
  const dateCol = column("date", "created", "time", "تاريخ", "وقت");
  const sourceCol = column("source", "platform", "مصدر", "منصة");
  const reviews: RawReview[] = [];
  let skipped = 0;
  for (const line of lines.slice(1)) {
    const cells = splitDelimited(line, delimiter);
    const reviewText = (cells[textCol] ?? "").trim();
    const rating = cleanRating((cells[ratingCol] ?? "").trim());
    // A rating with an empty comment is still a data point for the picture.
    if (!reviewText && rating === null) { skipped++; continue; }
    const source = sourceCol >= 0 ? sourceFromText(cells[sourceCol] ?? "") ?? "pasted" : "pasted";
    const date = dateCol >= 0 ? parseReviewDate(cells[dateCol] ?? "") : null;
    reviews.push({
      id: `rev-${reviews.length + 1}`,
      tenant_slug: tenantSlug,
      source,
      author: authorCol >= 0 ? (cells[authorCol] ?? "").trim().slice(0, 80) || null : null,
      text: reviewText.slice(0, 4000),
      rating,
      reviewed_at: date ? cairoMidnightEpoch(date) : null,
    });
  }
  return { reviews, skipped };
}

const META_SEPARATOR = /[·|•\t]+/u;

function metaParts(line: string): string[] {
  return line.split(META_SEPARATOR).map(part => part.trim()).filter(Boolean);
}

function isMetaLine(line: string): boolean {
  const trimmed = String(line ?? "").trim();
  if (!trimmed) return false;
  const parts = metaParts(trimmed);
  if (parts.length > 1) {
    return parts.some(part => parseRating(part) !== undefined || sourceFromText(part) !== null || parseReviewDate(part) !== null);
  }
  // A line on its own is metadata only when it is unambiguously one thing.
  if (trimmed.length > 40) return false;
  if (/^[★⭐☆\s]+$/u.test(trimmed)) return true;
  if (/^[1-5]\s*(?:\/\s*5|من\s*5|نجوم|نجمة|نجمه|stars?)$/iu.test(trimmed)) return true;
  if (/^(?:google|جوجل|facebook|فيسبوك|فيس\s*بوك)$/iu.test(trimmed)) return true;
  return parseReviewDate(trimmed) !== null;
}

function parseReviewBlock(lines: string[], tenantSlug: string, index: number): RawReview | null {
  let consumed = 0;
  const parts: string[] = [];
  // Up to three leading metadata lines: source, stars, date, each its own line.
  while (consumed < lines.length && consumed < 3 && isMetaLine(lines[consumed])) {
    parts.push(...metaParts(lines[consumed]));
    consumed++;
  }
  let textLines = lines.slice(consumed);
  let source: ReviewSource = "pasted";
  let author: string | null = null;
  let rating: number | null = null;
  let date: string | null = null;
  {
    const leftovers: string[] = [];
    for (const part of parts) {
      const inline = /^(.+?):\s+(.{8,})$/u.exec(part);
      if (inline && parseRating(inline[1]) === undefined && sourceFromText(inline[1]) === null && !parseReviewDate(inline[1])) {
        textLines = [inline[2].trim(), ...textLines];
        leftovers.push(inline[1].trim());
        continue;
      }
      const foundSource = sourceFromText(part);
      if (foundSource) { source = foundSource; continue; }
      // A bare 1..5 beside a source and a name is the rating column.
      if (/^[1-5]$/u.test(part)) { rating = Number(part); continue; }
      const foundRating = parseRating(part);
      if (foundRating !== undefined) { rating = foundRating; continue; }
      const foundDate = parseReviewDate(part);
      if (foundDate) { date = foundDate; continue; }
      leftovers.push(part.replace(/^(?:الاسم|اسم|name)\s*[:=]\s*/iu, "").trim());
    }
    author = leftovers.find(part => part.length > 0)?.slice(0, 80) ?? null;
  }
  const text = textLines.join("\n").trim();
  if (!text && rating === null) return null;
  return {
    id: `rev-${index}`,
    tenant_slug: tenantSlug,
    source,
    author,
    text: text.slice(0, 4000),
    rating,
    reviewed_at: date ? cairoMidnightEpoch(date) : null,
  };
}

/**
 * Reads pasted reviews: CSV/TSV exports first (Google Business Profile lets an
 * owner download one), then plain blocks where the first line may carry
 * `المصدر · الدرجة · التاريخ · الاسم` and the rest is the review itself.
 * A block with no metadata is still a review: source pasted, rating absent.
 */
export function parseReviews(input: string, tenantSlug: string): ParsedReviews {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const text = String(input ?? "").replace(/\r\n?/gu, "\n").trim();
  if (!text) return { reviews: [], skipped: 0 };
  const csv = parseReviewCsv(text, tenantSlug);
  if (csv) return csv;

  const lines = text.split("\n").map(line => line.trim());
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (!line) {
      if (current.length) { blocks.push(current); current = []; }
      continue;
    }
    // A metadata line after actual review text starts the next review;
    // consecutive metadata lines (source, stars, date) stay in one block.
    if (current.length > 1 && isMetaLine(line) && current.some(existing => !isMetaLine(existing))) {
      blocks.push(current);
      current = [];
    }
    current.push(line);
  }
  if (current.length) blocks.push(current);

  const reviews: RawReview[] = [];
  let skipped = 0;
  for (const block of blocks) {
    const review = parseReviewBlock(block, tenantSlug, reviews.length + skipped + 1);
    if (review) reviews.push(review);
    else skipped++;
  }
  return { reviews, skipped };
}

// ---------------------------------------------------------------------------
// Sentiment and themes
// ---------------------------------------------------------------------------
const POSITIVE_RX = /(?:شكرًا|شكرا|ممتاز|ممتازة|رائع|رائعة|تمام|حبيت|عجبني|أحسن|احسن|كويس|كويسة|محترم|محترمة|لطيف|لطيفة|سريع|سريعة|thanks|thank you|great|excellent|amazing|perfect|love it|recommend|good|fast|friendly)/iu;
const NEGATIVE_RX = /(?:سيء|سيئة|وحش|وحشة|مش\s+(?:واضح|واضحة|راضي|راضية|حلو|حلوة|كويس|كويسة|مظبوط|مناسب)|زعلان|مشكلة|عيب|بايظ|اتأخر|اتاخر|تأخير|تاخير|محدش رد|مفيش رد|استنيت|غالي|مش محترم|قذر|bad|poor|terrible|awful|never again|late|slow|rude|broken|disappointed|no response|ignored|expensive)/iu;

function sentimentOf(rating: number | null, text: string): { sentiment: Sentiment; basis: "rating" | "text" | "none" } {
  if (rating !== null) {
    return { sentiment: rating >= 4 ? "positive" : rating === 3 ? "mixed" : "negative", basis: "rating" };
  }
  const positive = POSITIVE_RX.test(text);
  const negative = NEGATIVE_RX.test(text);
  if (positive && negative) return { sentiment: "mixed", basis: "text" };
  if (positive) return { sentiment: "positive", basis: "text" };
  if (negative) return { sentiment: "negative", basis: "text" };
  return { sentiment: "unclear", basis: "none" };
}

interface ThemeRule { id: string; label: string; pattern: RegExp }
const THEME_RULES: ThemeRule[] = [
  { id: "wait", label: "الانتظار والتأخير", pattern: /(?:انتظار|استنى|استنيت|استنين|اتأخر|اتاخر|تأخير|تاخير|بطيء|بطيئة|بطئ|مستني|مستنية|wait|waited|waiting|late|delay|delayed|slow|took forever|took \d+ (?:days|weeks))/iu },
  { id: "no-response", label: "عدم الرد والمتابعة", pattern: /(?:محدش رد|مفيش رد|مردوش|ماردوش|مش بيردوا|مش بترد|محدش بيرد|مفيش متابعة|مفيش متابعه|متابعة سيئة|تجاهل|no response|never responded|never called back|ignored|unresponsive|no follow.?up)/iu },
  { id: "price", label: "السعر والقيمة", pattern: /(?:غالي|غالية|السعر|سعر|أسعار|اسعار|تكلفة|مصاريف|فلوس كتير|مبالغ|expensive|pricey|price|cost|overpriced|cheap)/iu },
  { id: "quality", label: "جودة الشغل", pattern: /(?:جودة|رديء|رديئة|سيء|سيئة|وحش|وحشة|بايظ|مش شغال|مش مظبوط|عيب|كسر|broken|defective|poor quality|bad quality|didn.?t work|not working)/iu },
  { id: "staff", label: "التعامل والخدمة", pattern: /(?:موظف|موظفين|فريق|خدمة العملاء|تعامل|محترم|محترمة|لطيف|لطيفة|rude|staff|team|service|helpful|friendly|unprofessional)/iu },
  { id: "clean", label: "النظافة", pattern: /(?:نظافة|نضيف|نظيف|قذر|قذرة|رائحة|dirty|unclean|clean|filthy|smell)/iu },
  { id: "delivery", label: "التسليم والشحن", pattern: /(?:توصيل|شحن|الأوردر|اوردر|طلبية|delivery|shipping|order|delivered|package)/iu },
  { id: "praise", label: "الإشادة والرضا", pattern: /(?:شكرًا|شكرا|ممتاز|ممتازة|رائع|رائعة|تمام|حبيت|عجبني|أحسن|احسن|thanks|thank you|great|excellent|amazing|perfect|love it|recommend)/iu },
  { id: "booking", label: "الحجز والمواعيد", pattern: /(?:حجز|موعد|مواعيد|ميعاد|appointment|booking|reschedul|double.?book)/iu },
];

function themesOf(text: string): string[] {
  return THEME_RULES.filter(rule => rule.pattern.test(text)).map(rule => rule.id);
}

function clampQuote(text: string, max = 220): string {
  const value = text.replace(/\s+/gu, " ").trim();
  return value.length > max ? value.slice(0, max - 1).trimEnd() + "…" : value;
}

// ---------------------------------------------------------------------------
// Rating picture: per source, never blended
// ---------------------------------------------------------------------------
function roundOne(value: number): number {
  return Math.round(value * 10) / 10;
}

function sourceRating(source: ReviewSource, reviews: readonly ReviewRecord[]): SourceRating {
  const mine = reviews.filter(review => review.source === source);
  const ratings = mine.map(review => review.rating).filter((rating): rating is number => rating !== null);
  const average = ratings.length ? roundOne(ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length) : null;
  return {
    source,
    label: SOURCE_LABELS[source],
    reviews: mine.length,
    rated: ratings.length,
    unrated: mine.length - ratings.length,
    average,
    average_label: average === null ? UNAVAILABLE : `${average.toFixed(1)} من 5 (${ratings.length} تقييم بدرجة)`,
  };
}

function ratingPicture(reviews: readonly ReviewRecord[]): RatingPicture {
  const present = REVIEW_SOURCES.filter(source => reviews.some(review => review.source === source));
  return {
    sources: present.map(source => sourceRating(source, reviews)),
    blended_average: null,
    blended_average_label: UNAVAILABLE,
    note: "كل مصدر بيتحسب لوحده، ومفيش متوسط واحد بيجمعهم: جمهور جوجل وجمهور فيسبوك مختلفين.",
  };
}

// ---------------------------------------------------------------------------
// Replies: Arabic, tone-matched, always a draft
// ---------------------------------------------------------------------------
export function numericTokens(text: string): string[] {
  return (toWesternDigits(text).match(/\d[\d.,]*/gu) ?? []).map(token => token.replace(/[.,]+$/u, ""));
}

/** Figures in a draft that the sources do not contain. Must always be empty. */
export function unsupportedNumbers(draft: string, sources: readonly string[]): string[] {
  const allowed = new Set(sources.flatMap(source => numericTokens(source)));
  return numericTokens(draft).filter(token => !allowed.has(token));
}

/** Phrases that turn a reply into an argument. A public draft never carries one. */
export const DEFENSIVE_MARKERS = ["سياسة", "سجلاتنا", "حسب سجلات", "غير صحيح", "مش صح", "policy", "our records", "however"] as const;

export function isDefensive(text: string): boolean {
  return DEFENSIVE_MARKERS.some(marker => text.includes(marker));
}

const EGYPTIAN_MARKERS = /(?:مش|مفيش|دلوقتي|خالص|أوي|اوي|كويس|كويسة|بتاع|عشان|لسه|حاجة|ازاي|إزاي|بجد|حضرتك|عايز|عاوزة)/u;

function isEgyptian(text: string): boolean {
  return EGYPTIAN_MARKERS.test(text);
}

function firstSentence(text: string, max = 90): string {
  const sentence = text.replace(/\s+/gu, " ").trim().split(/[.!؟?\n]/u)[0].trim() || text.trim();
  return sentence.length > max ? sentence.slice(0, max - 1).trimEnd() + "…" : sentence;
}

function themeLabel(id: string): string {
  return THEME_RULES.find(rule => rule.id === id)?.label ?? id;
}

function draftForReview(review: ReviewRecord, owner: OwnerProfile): PublicReplyDraft | null {
  if (!review.text.trim()) return null;
  const name = review.author ? ` ${review.author}` : "";
  const language: PublicReplyDraft["language"] = isEgyptian(review.text) ? "ar-EG" : "ar";
  const contact = owner.contact?.trim() || null;
  const routeAr = contact
    ? `لو تحب، اتصل بينا على ${contact} ونكمل الموضوع مباشرة.`
    : "لو تحب نكمل الموضوع، ابعتلنا وسيلة تواصل في رسالة خاصة وهنرجعلك.";
  const routeEg = contact
    ? `لو تحب، كلمنا على ${contact} ونكمل الموضوع على طول.`
    : "لو تحب نكمل الموضوع، ابعتلنا وسيلة تواصل في رسالة خاصة وهنرجعلك.";
  const sign = owner.name?.trim() ? `\n${owner.name.trim()}` : "";
  const quote = firstSentence(review.text);

  let kind: PublicReplyDraft["kind"];
  let tone: PublicReplyDraft["tone"];
  let body: string;
  if (review.sentiment === "positive") {
    kind = "thanks";
    tone = "warm";
    body = language === "ar-EG"
      ? `شكرًا${name} على كلامك. مبسوطين إن التجربة عجبتك، وتحت أمرك في أي وقت.`
      : `شكرًا${name} على كلامك. يسعدنا أن التجربة كانت جيدة، ونرحب بكم في أي وقت.`;
  } else if (review.sentiment === "negative") {
    kind = "acknowledgement";
    tone = "apology";
    body = language === "ar-EG"
      ? `آسفين${name} على اللي حصل: «${quote}». التجربة دي مش اللي بنتمناها، وفريقنا بيراجع التفاصيل دلوقتي. ${routeEg}`
      : `نعتذر${name} عن التجربة التي وصفتها: «${quote}». هذا ليس المستوى الذي نريده، وفريقنا يراجع التفاصيل الآن. ${routeAr}`;
  } else {
    kind = "balanced";
    tone = "balanced";
    body = language === "ar-EG"
      ? `شكرًا${name} على صراحتك. آسفين على الجزء اللي ماكانش على المستوى، وبنراجع التفاصيل اللي ذكرتها. ${routeEg}`
      : `شكرًا${name} على صراحتك. نعتذر عن الجزء الذي لم يكن على المستوى، ونراجع التفاصيل التي ذكرتها. ${routeAr}`;
  }
  const text = [body, sign].filter(Boolean).join("").trim();

  if (review.sentiment === "negative" && isDefensive(text)) return null;
  const sources = [review.text, review.author ?? "", owner.name ?? "", owner.contact ?? ""];
  if (unsupportedNumbers(text, sources).length) return null;
  return {
    tenant_slug: review.tenant_slug,
    review_id: review.id,
    source: review.source,
    text,
    language,
    tone,
    kind,
    requires_approval: true,
    approval: { surface: "company_task_review", state: "review", post_tool: "owner_confirms_in_dashboard" },
    numbers_checked: numericTokens(text),
    posted: false,
  };
}

// ---------------------------------------------------------------------------
// Internal escalations
// ---------------------------------------------------------------------------
const SEVERE_RX = /(?:ضرر|اتأذيت|اتاذيت|مرض|اتعبت|تعبان|خسرت|احتيال|نصب|حريق|خطر|سلامة|injur|hurt|sick|unsafe|danger|fraud|scam|lost money)/iu;

function escalationFor(review: ReviewRecord, now: Date): InternalFollowup | null {
  const complaint = review.rating !== null && review.rating <= 2;
  if (!complaint && review.sentiment !== "negative") return null;
  const high = review.rating === 1 || SEVERE_RX.test(review.text);
  const today = cairoToday(now);
  const due = cairoMidnightEpoch(addDays(today, high ? 1 : 3));
  const why = review.rating !== null
    ? `تقييم ${review.rating_label} يحتاج متابعة المالك قبل أي رد علني.`
    : "نص التقييم سلبي من غير درجة؛ يحتاج متابعة المالك قبل أي رد علني.";
  const title = `متابعة تقييم ${review.rating_label} · ${SOURCE_LABELS[review.source]} · ${clampQuote(review.text, 90)}`.slice(0, 200);
  return {
    tenant_slug: review.tenant_slug,
    review_id: review.id,
    priority: high ? "high" : "normal",
    reason: why,
    assignee: "owner",
    task: {
      kind: "task",
      title,
      details: [
        `المصدر: ${SOURCE_LABELS[review.source]} · الدرجة: ${review.rating_label} · الكاتب: ${review.author ?? UNAVAILABLE}`,
        `نص التقييم كما وصل: «${review.text.trim()}»`,
        high ? "أولوية عالية: راجع التفاصيل واتصل بالعميل قبل نشر أي رد علني." : "راجع التفاصيل وقرر الرد المناسب.",
        "ممنوع نشر رد علني قبل اعتماد المالك من البوابة.",
      ].join("\n"),
      assignee: "owner",
      due_at: due,
    },
  };
}

// ---------------------------------------------------------------------------
// Quiet customers and win-backs
// ---------------------------------------------------------------------------
function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

interface CustomerSeed { entry: CustomerHistoryEntry; orders: number[]; gaps: number[] }

function quietCustomers(customers: readonly CustomerHistoryEntry[], reviews: readonly ReviewRecord[], now: Date): QuietCustomer[] {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const seeds: CustomerSeed[] = [];
  for (const entry of customers) {
    const orders = entry.orders.map(order => Number(order?.at)).filter(at => Number.isFinite(at) && at > 0).sort((a, b) => a - b);
    if (!orders.length) continue;
    const gaps = orders.slice(1).map((at, index) => (at - orders[index]) / DAY_SECONDS).filter(gap => gap > 0);
    seeds.push({ entry, orders, gaps });
  }
  const businessMedian = median(seeds.flatMap(seed => seed.gaps));

  const negativeRefs = new Set(reviews.filter(review => review.sentiment === "negative" && review.customer_ref)
    .map(review => String(review.customer_ref)));

  const result: QuietCustomer[] = [];
  for (const seed of seeds) {
    const ownMedian = seed.orders.length >= 3 ? median(seed.gaps) : null;
    const normal = ownMedian ?? businessMedian;
    const basis: QuietCustomer["basis"] = ownMedian !== null ? "own-median" : "business-median-estimate";
    const gap = Math.max(0, Math.round((nowSeconds - seed.orders[seed.orders.length - 1]) / DAY_SECONDS));
    if (normal === null || gap <= normal * 2) continue;
    const read: QuietCustomer["read"] = gap > normal * 3 ? "gone" : "quiet";

    const amounts = seed.entry.orders.map(order => order?.amount_egp).filter((amount): amount is number => typeof amount === "number" && Number.isFinite(amount) && amount >= 0);
    const missing = seed.entry.orders.length - amounts.length;
    const lifetime = amounts.length ? amounts.reduce((sum, amount) => sum + amount, 0) : null;
    const lifetimeLabel = lifetime === null ? UNAVAILABLE
      : missing ? `${formatEgp(lifetime)} (المعروف فقط؛ ${missing} طلب بمبلغ غير متاح)` : formatEgp(lifetime);

    const negative = negativeRefs.has(seed.entry.customer_ref);
    result.push({
      tenant_slug: seed.entry.tenant_slug,
      customer_ref: seed.entry.customer_ref,
      name: seed.entry.name ?? null,
      orders: seed.orders.length,
      normal_interval_days: normal === null ? null : Math.round(normal),
      current_gap_days: gap,
      read,
      basis,
      lifetime_egp: lifetime,
      lifetime_label: lifetimeLabel,
      negative_review: negative,
      rank_reason: negative ? "تقييم سلبي مسجّل على العميل" : read === "gone" ? "فاتت مدة طويلة عن إيقاعه" : "سكت أكتر من عادته",
    });
  }

  // Past value first, but the customer who complained and left comes first:
  // the fix is already known for them.
  return result.sort((a, b) =>
    Number(b.negative_review) - Number(a.negative_review)
    || (b.lifetime_egp ?? -1) - (a.lifetime_egp ?? -1)
    || b.current_gap_days - a.current_gap_days).slice(0, 15);
}

function winBackQuestion(offer: AuthorizedOffer | null | undefined): string | null {
  if (!offer) return "قبل ما أكتب رسائل الاسترجاع: إيه المتاح؟ خصم، خدمة مجانية، مكالمة منك، ولا رسالة شخصية بدون عرض؟ مش هكتب عرض من عندي.";
  if ((offer.kind === "discount" || offer.kind === "free_service") && !offer.text?.trim()) {
    return "العرض محتاج نصه: اكتبلي بالظبط إيه العرض المتاح (الخصم أو الخدمة) عشان أضمّنه في الرسالة.";
  }
  return null;
}

function winBacksFor(quiet: readonly QuietCustomer[], offer: AuthorizedOffer | null | undefined, owner: OwnerProfile): WinBackDraft[] {
  if (!offer) return [];
  const drafts: WinBackDraft[] = [];
  for (const customer of quiet) {
    const name = customer.name?.trim();
    const hello = name ? `يا ${name}` : "أهلاً";
    const offerLine = offer.kind === "discount" || offer.kind === "free_service" ? offer.text?.trim() || null : null;
    if ((offer.kind === "discount" || offer.kind === "free_service") && !offerLine) continue;
    const body = offer.kind === "call"
      ? `${hello}، وحشتنا. هنتصل بيك قريب نتطمن على اللي محتاجه.`
      : offer.kind === "none"
        ? `${hello}، وحشتنا. حبيت أطمن عليك وأسأل إذا كان فيه حاجة نقدر نساعدك فيها.`
        : `${hello}، وحشتنا. ${offerLine}`;
    const text = [body, owner.name?.trim()].filter(Boolean).join("\n");
    const sources = [customer.name ?? "", offer.text ?? "", owner.name ?? ""];
    if (unsupportedNumbers(text, sources).length) continue;
    drafts.push({
      tenant_slug: customer.tenant_slug,
      customer_ref: customer.customer_ref,
      text,
      offer_kind: offer.kind,
      requires_approval: true,
      approval: { surface: "company_task_review", state: "review", send_tool: "owner_confirms_in_dashboard" },
      numbers_checked: numericTokens(text),
    });
  }
  return drafts;
}

// ---------------------------------------------------------------------------
// Applying the internal work: business-core scheduleTask, nothing external
// ---------------------------------------------------------------------------
export interface ReviewTaskInput {
  title: string;
  details?: string;
  dueAt?: number;
  assignee?: string;
  sourceKind?: string;
  sourceId?: string;
}
export interface ReviewActionDeps {
  /**
   * Bound by the caller to one tenant and one env, e.g.
   * `input => scheduleTask(env, tenantSlug, input)`. The binding must be the
   * same tenant passed to applyReviewActions; each escalation is checked again.
   */
  scheduleTask(input: ReviewTaskInput): Promise<{ ok: boolean; id?: string; detail: string; available: boolean }>;
}
export interface ReviewActionReceipt {
  tenant_slug: string;
  kind: "escalation";
  review_id: string;
  ok: boolean;
  id: string | null;
  detail: string;
  external_execution: false;
}

/**
 * Writes the internal escalations through business-core's scheduleTask.
 * It never posts a reply and never sends a win-back: those stay drafts on the
 * company_tasks review surface.
 */
export async function applyReviewActions(
  deps: ReviewActionDeps, tenantSlug: string, escalations: readonly InternalFollowup[],
): Promise<ReviewActionReceipt[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const receipts: ReviewActionReceipt[] = [];
  for (const escalation of escalations) {
    const base = { tenant_slug: tenantSlug, kind: "escalation" as const, review_id: escalation.review_id, external_execution: false as const };
    if (escalation.tenant_slug !== tenantSlug) {
      receipts.push({ ...base, ok: false, id: null, detail: "مرفوض: التقييم تابع لمنشأة أخرى." });
      continue;
    }
    try {
      const result = await deps.scheduleTask({
        title: escalation.task.title,
        details: escalation.task.details,
        ...(escalation.task.due_at ? { dueAt: escalation.task.due_at } : {}),
        assignee: escalation.task.assignee,
        sourceKind: "manual",
        sourceId: escalation.review_id,
      });
      receipts.push({ ...base, ok: result.ok, id: result.id ?? null, detail: result.detail });
    } catch (error) {
      receipts.push({ ...base, ok: false, id: null, detail: error instanceof Error ? error.message : "escalation_failed" });
    }
  }
  return receipts;
}

// ---------------------------------------------------------------------------
// The digest (MSA) and the spoken summary (Egyptian)
// ---------------------------------------------------------------------------
function sourcePull(source: ReviewSource, reviews: readonly ReviewRecord[]): SourcePull {
  const count = reviews.filter(review => review.source === source).length;
  return {
    source,
    label: SOURCE_LABELS[source],
    count,
    note: count ? "" : `${UNAVAILABLE} (لم يُقرأ أي تقييم)`,
  };
}

export function renderReviewDocument(report: ReviewReport): string {
  const lines: string[] = [];
  lines.push(`التقييمات والسمعة · ${report.tenant_slug} · ${report.today_cairo}`);
  lines.push("المصادر: " + report.sources_pulled.map(pull =>
    `${pull.label}: ${pull.count}${pull.note ? " — " + pull.note : ""}`).join(" · "));
  lines.push("");
  if (report.rating.sources.length) {
    lines.push("صورة التقييم (كل مصدر لوحده، ولا تُجمع):");
    for (const source of report.rating.sources) {
      lines.push(`- ${source.label}: ${source.average_label} · ${source.reviews} تقييم (${source.unrated} بدون درجة)`);
    }
    lines.push(report.rating.note);
  } else {
    lines.push(`صورة التقييم: ${UNAVAILABLE} — لا توجد تقييمات مقروءة.`);
  }

  if (report.themes.length) {
    lines.push("", `المواضيع (${report.themes.length})، مرتبة بعدد الإشارات:`);
    report.themes.forEach((theme, index) => {
      lines.push(`${index + 1}. ${theme.label} (${theme.count})`);
      for (const quote of theme.quotes) {
        lines.push(`   - «${quote.text}» [${quote.source_label} · ${quote.rating_label}${quote.author ? " · " + quote.author : ""}]`);
      }
    });
  } else {
    lines.push("", "المواضيع: غير متاحة — لا يوجد نص تقييم كافٍ.");
  }

  lines.push("", `مسودات ردود علنية للاعتماد (${report.drafts.length}) — لا يُنشر أي رد قبل موافقتك:`);
  for (const draft of report.drafts) {
    lines.push(`- ${draft.review_id} · ${SOURCE_LABELS[draft.source]} · (${draft.language === "ar-EG" ? "مصري" : "فصحى"})`);
    lines.push(`  الرد المقترح: ${draft.text.replace(/\n/gu, " / ")}`);
  }

  if (report.escalations.length) {
    lines.push("", `تصعيدات داخلية (${report.escalations.length}):`);
    for (const escalation of report.escalations) {
      lines.push(`- [${escalation.priority === "high" ? "أولوية عالية" : "عادية"}] ${escalation.task.title}`);
      lines.push(`  ${escalation.reason}`);
    }
  }

  if (report.quiet_customers.length) {
    lines.push("", `عملاء ساكتون يستحقون متابعة (${report.quiet_customers.length}):`);
    for (const customer of report.quiet_customers) {
      lines.push(`- ${customer.name ?? customer.customer_ref} · آخر طلب منذ ${customer.current_gap_days} يومًا · القيمة: ${customer.lifetime_label} · ${customer.read === "gone" ? "بعيد عن إيقاعه" : "ساكت"}${customer.basis === "business-median-estimate" ? " (تقدير)" : ""} · ${customer.rank_reason}`);
    }
  }
  if (report.win_back_question) lines.push("", report.win_back_question);
  if (report.win_backs.length) {
    lines.push("", `مسودات استرجاع للاعتماد (${report.win_backs.length}) — لا تُرسل قبل موافقتك:`);
    for (const draft of report.win_backs) lines.push(`- ${draft.customer_ref}: ${draft.text.replace(/\n/gu, " / ")}`);
  }
  if (report.rejected_foreign) lines.push("", `تم رفض ${report.rejected_foreign} عنصرًا تابعًا لمنشأة أخرى.`);
  if (report.rejected_invalid) lines.push("", `تم رفض ${report.rejected_invalid} عنصرًا ناقص البيانات.`);
  lines.push("", report.quiet_customers.length
    ? "لا يُنشر أي رد علني ولا تُرسل أي رسالة استرجاع من غير اعتمادك. تحب نراجع الردود واحدة واحدة؟"
    : "لا يُنشر أي رد علني من غير اعتمادك. تحب نراجع الردود واحدة واحدة؟");
  return lines.join("\n");
}

export function renderReviewSpeech(report: ReviewReport): string {
  const parts: string[] = [];
  const rated = report.rating.sources.flatMap(source => source.average === null ? [] : [source]);
  parts.push(`قريت ${report.reviews.length} تقييم.`);
  if (!rated.length) parts.push("مفيش درجات في التقييمات اللي وصلت، فمش هقولك متوسط من عندي.");
  else parts.push("الدرجات: " + rated.map(source => `${source.label} ${source.average!.toFixed(1)} من 5`).join("، ") + "، وكل مصدر لوحده.");
  const top = report.themes[0];
  if (top) parts.push(`أكبر موضوع: ${top.label} (${top.count} إشارات).`);
  if (report.escalations.length) parts.push(`فيه ${report.escalations.length} تصعيد داخلي، أهمهم للتقييمات الضعيفة.`);
  if (report.drafts.length) parts.push(`وجهزت ${report.drafts.length} مسودة رد للاعتماد. مفيش حاجة بتتنشر من غير موافقتك.`);
  else parts.push("مفيش مسودات ردود جاهزة.");
  if (report.quiet_customers.length) parts.push(`وفيه ${report.quiet_customers.length} عميل ساكت يستاهل متابعة.`);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// One reputation pass
// ---------------------------------------------------------------------------
export function analyzeReputation(batch: ReviewBatch): ReviewReport {
  if (!TENANT_SLUG_PATTERN.test(batch.tenant_slug)) throw new Error("invalid_tenant_slug");
  const now = asDate(batch.now ?? new Date());
  let rejectedForeign = 0;
  let rejectedInvalid = 0;

  const records: ReviewRecord[] = [];
  for (const [index, raw] of (batch.reviews ?? []).entries()) {
    if (!raw || typeof raw !== "object") { rejectedInvalid++; continue; }
    if (raw.tenant_slug !== batch.tenant_slug) { rejectedForeign++; continue; }
    const source = REVIEW_SOURCES.includes(raw.source) ? raw.source : "other";
    const rating = cleanRating(raw.rating ?? null);
    const text = typeof raw.text === "string" ? raw.text.trim().slice(0, 4000) : "";
    if (!text && rating === null) { rejectedInvalid++; continue; }
    let reviewedAt: number | null = null;
    let reviewedOn: string | null = null;
    if (typeof raw.reviewed_at === "number" && Number.isFinite(raw.reviewed_at) && raw.reviewed_at > 0) {
      reviewedAt = Math.floor(raw.reviewed_at);
      reviewedOn = cairoToday(reviewedAt);
    } else if (raw.reviewed_at instanceof Date && Number.isFinite(raw.reviewed_at.getTime())) {
      reviewedAt = Math.floor(raw.reviewed_at.getTime() / 1000);
      reviewedOn = cairoToday(reviewedAt);
    } else if (typeof raw.reviewed_at === "string") {
      const iso = parseReviewDate(raw.reviewed_at);
      if (iso) { reviewedOn = iso; reviewedAt = cairoMidnightEpoch(iso); }
    }
    const { sentiment, basis } = sentimentOf(rating, text);
    records.push({
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 128) : `rev-${index + 1}`,
      tenant_slug: batch.tenant_slug,
      source,
      author: raw.author ? String(raw.author).trim().slice(0, 80) || null : null,
      text,
      rating,
      rating_label: ratingLabel(rating),
      reviewed_at: reviewedAt,
      reviewed_on_cairo: reviewedOn,
      sentiment,
      sentiment_basis: basis,
      themes: themesOf(text),
      customer_ref: raw.customer_ref ? String(raw.customer_ref).trim().slice(0, 128) || null : null,
    });
  }

  const customers: CustomerHistoryEntry[] = [];
  for (const entry of batch.customers ?? []) {
    if (!entry || typeof entry !== "object" || typeof entry.customer_ref !== "string" || !entry.customer_ref.trim()
        || !Array.isArray(entry.orders)) { rejectedInvalid++; continue; }
    if (entry.tenant_slug !== batch.tenant_slug) { rejectedForeign++; continue; }
    customers.push(entry);
  }

  const clusterMap = new Map<string, ThemeQuote[]>();
  for (const review of records) {
    for (const id of review.themes) {
      const quotes = clusterMap.get(id) ?? [];
      quotes.push({
        review_id: review.id,
        source: review.source,
        source_label: SOURCE_LABELS[review.source],
        rating_label: review.rating_label,
        author: review.author,
        text: clampQuote(review.text),
      });
      clusterMap.set(id, quotes);
    }
  }
  const themes: ThemeCluster[] = THEME_RULES
    .map(rule => ({ id: rule.id, label: rule.label, count: clusterMap.get(rule.id)?.length ?? 0, quotes: (clusterMap.get(rule.id) ?? []).slice(0, 3) }))
    .filter(theme => theme.count > 0)
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "ar"));

  const owner: OwnerProfile = batch.owner ?? {};
  const drafts = records.map(review => draftForReview(review, owner)).filter((draft): draft is PublicReplyDraft => draft !== null);
  const escalations = records.map(review => escalationFor(review, now)).filter((entry): entry is InternalFollowup => entry !== null);
  const quiet = quietCustomers(customers, records, now);
  const winBacks = winBacksFor(quiet, batch.authorized_offer, owner);

  const report: ReviewReport = {
    tenant_slug: batch.tenant_slug,
    generated_at: now.toISOString(),
    today_cairo: cairoToday(now),
    currency: CURRENCY,
    time_zone: TIME_ZONE,
    reviews: records,
    rating: ratingPicture(records),
    themes,
    drafts,
    escalations,
    quiet_customers: quiet,
    win_backs: winBacks,
    win_back_question: quiet.length ? winBackQuestion(batch.authorized_offer) : null,
    rejected_foreign: rejectedForeign,
    rejected_invalid: rejectedInvalid,
    sources_pulled: REVIEW_SOURCES.map(source => sourcePull(source, records)),
    digest: "",
    speech: "",
  };
  report.digest = renderReviewDocument(report);
  report.speech = renderReviewSpeech(report);
  return report;
}

/** Parse a pasted/exported batch and analyze it in one call. */
export function reviewReportFromText(
  text: string, tenantSlug: string,
  options: Omit<ReviewBatch, "tenant_slug" | "reviews"> = {},
): ReviewReport {
  const parsed = parseReviews(text, tenantSlug);
  return analyzeReputation({ tenant_slug: tenantSlug, reviews: parsed.reviews, ...options });
}

/** The label for a theme id, for callers rendering their own cards. */
export function reviewThemeLabel(id: string): string {
  return themeLabel(id);
}
