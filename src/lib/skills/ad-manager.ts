// ============================================================================
// Ad Manager — campaign CSV analysis, rankings, Arabic copy (Mizan skill)
// ============================================================================
// Destination: src/lib/skills/ad-manager.ts
//
// Flow: a campaign CSV export (Meta, TikTok, or any platform) -> per-campaign
// metrics, each ratio tied to the base it can actually touch -> platform rows
// and CRM rows kept apart -> waste / winner rankings -> change recommendations,
// each carrying its own approval task -> optional Arabic copy variants and a
// text-only creative brief.
//
// Rules:
//   - tenant_slug comes from the signed session; every D1 statement binds it.
//   - There is no ad-account API and no ad write here. A change is only ever a
//     recommendation plus a company_tasks row in state 'review' (the approval
//     gate); execution stays with the owner in Ads Manager.
//   - No number is invented: a missing column or blank cell is null and renders
//     "غير متاح", never 0. A campaign with spend and zero tracked sales is "no
//     attributed sales", never "0 ROI".
//   - No blended ROI: platform counts and CRM counts live in separate fields
//     and are never summed, averaged or divided into one figure.
//   - Money is EGP with the ISO code; dates are Africa/Cairo.
//   - No imports: self-contained so it can be dropped into the repo and run
//     directly under `node --test`.

export const AD_MANAGER_SKILL_ID = "ad-manager";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
export const ADS_TASK_ROLE = "ad-manager";
// Volumes below which the source skill refuses a verdict (diagnostics.md).
export const MIN_IMPRESSIONS_FOR_VERDICT = 1000;
export const MIN_RESULTS_FOR_VERDICT = 15;
// The largest budget move recommended at once (change_playbook.md: 20-30%).
export const MAX_BUDGET_STEP = 0.2;
// "Problem" in the source's status cutoffs: 40%+ worse than the account's own.
export const HIGH_COST_FACTOR = 1.4;
export const ROI_NOTE =
  "لا يوجد رقم ROI واحد: أرقام المنصة وأرقام CRM تقيس أشياء مختلفة. المنصة تحسب المشاهدة وعبر الأجهزة ونافذة الإسناد، وCRM يسجل ما تم وسمه فقط. لا تُجمع ولا تُوسط ولا يُقدَّم بينهما رقم موحّد.";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;

// ---------------------------------------------------------------------------
// Small guards and formatters
// ---------------------------------------------------------------------------
export function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new Error("invalid_tenant_slug");
}

export function normalizeDigits(value: string): string {
  return String(value ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

const round2 = (value: number) => Math.round(value * 100) / 100;

export function formatEgp(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return NOT_AVAILABLE;
  const value = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(round2(amount));
  return value + " جنيه مصري (EGP)";
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return NOT_AVAILABLE;
  return new Intl.NumberFormat("en-US").format(value);
}

export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return NOT_AVAILABLE;
  return (value * 100).toFixed(1) + "%";
}

function formatPlainNumber(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);
}

const cairoDayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
});

/** Today in Africa/Cairo as YYYY-MM-DD, built from parts, not a locale format. */
export function cairoToday(now: Date = new Date()): string {
  const parts = cairoDayFormat.formatToParts(now);
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function isoDay(value: unknown): string | null {
  const text = String(value ?? "").trim();
  if (!ISO_DAY.test(text)) return null;
  const parsed = Date.parse(text + "T00:00:00Z");
  return Number.isFinite(parsed) ? text : null;
}

export function median(values: number[]): number | null {
  const clean = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (!clean.length) return null;
  const middle = Math.floor(clean.length / 2);
  return clean.length % 2 ? clean[middle] : (clean[middle - 1] + clean[middle]) / 2;
}

// ---------------------------------------------------------------------------
// CSV cells: counts, money and currency
// ---------------------------------------------------------------------------
const EMPTY_CELL = /^(?:-|–|—|n\/?a|none|null|غير متاح|لا يوجد)$/iu;

/** A count cell. Blank, "-" and "غير متاح" are null (unknown), never 0. */
export function parseCountValue(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
  if (typeof raw !== "string") return null;
  const text = normalizeDigits(raw).replace(/\u066c/gu, ",").replace(/\u066b/gu, ".").trim();
  if (!text || EMPTY_CELL.test(text)) return null;
  const cleaned = text.replace(/[^\d.,]/gu, "").replace(/,/gu, "");
  if (!/^\d+(?:\.\d+)?$/u.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? Math.round(value) : null;
}

const CURRENCY_MARKERS: Array<[RegExp, string]> = [
  [/(?:جنيه\s+إسترليني|GBP|£)/iu, "GBP"],
  [/(?:USD|US\$|\$|دولار)/iu, "USD"],
  [/(?:EUR|€|يورو)/iu, "EUR"],
  [/(?:SAR|ريال\s+سعودي)/iu, "SAR"],
  [/(?:AED|درهم)/iu, "AED"],
  [/(?:KWD|دينار\s+كويتي)/iu, "KWD"],
  [/(?:QAR|ريال\s+قطري)/iu, "QAR"],
  [/(?:EGP|L\.?E\.?|ج\.?\s?م\.?|جنيه(?:\s+مصري)?)/iu, "EGP"],
];

/** The ISO code a text carries, or null when it names none. */
export function detectCurrency(text: string): string | null {
  for (const [pattern, code] of CURRENCY_MARKERS) if (pattern.test(String(text ?? ""))) return code;
  return null;
}

export interface SpendRead {
  egp: number | null;
  currency: string | null;
  /** The cell named (or the header implied) a currency other than EGP. */
  foreign: boolean;
  unreadable: boolean;
}

/**
 * A spend cell. A foreign currency is refused, never converted at an invented
 * rate. Unmarked amounts are read as EGP (the tenant's currency) and the report
 * states that assumption.
 */
export function parseSpendCell(raw: unknown, hint: string | null = null): SpendRead {
  const empty: SpendRead = { egp: null, currency: null, foreign: false, unreadable: true };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return empty;
    if (hint && hint !== CURRENCY) return { egp: null, currency: hint, foreign: true, unreadable: false };
    return { egp: round2(raw), currency: hint ?? CURRENCY, foreign: false, unreadable: false };
  }
  if (typeof raw !== "string") return empty;
  let text = normalizeDigits(raw).replace(/\u066c/gu, ",").replace(/\u066b/gu, ".").trim();
  if (!text || EMPTY_CELL.test(text)) return empty;
  const currency = detectCurrency(text) ?? hint;
  if (currency && currency !== CURRENCY) return { egp: null, currency, foreign: true, unreadable: false };
  const negative = /^\(.*\)$/u.test(text) || /^\s*-/u.test(text);
  text = text
    .replace(/[()]/gu, "")
    .replace(/(?:EGP|LE|L\.?E\.?|ج\.?\s?م\.?|جنيه(?:\s+مصري)?)/giu, "")
    .replace(/[,\s_]/gu, "");
  if (!/^-?\d+(?:\.\d+)?$/u.test(text)) return { egp: null, currency, foreign: false, unreadable: true };
  const amount = Number(text);
  if (!Number.isFinite(amount) || negative || amount < 0) return { egp: null, currency, foreign: false, unreadable: true };
  return { egp: round2(amount), currency: currency ?? CURRENCY, foreign: false, unreadable: false };
}

// ----------------------------------------------------------------------------
// CSV rows (quoted fields and multi-line quotes included)
// ----------------------------------------------------------------------------
export function parseCsvRows(input: string): string[][] {
  const source = String(input ?? "").replace(/^\uFEFF/u, "");
  const firstLine = source.split(/\r?\n/u)[0] ?? "";
  let delimiter = ",";
  let best = 0;
  for (const candidate of [",", ";", "\t"]) {
    const count = firstLine.split(candidate).length - 1;
    if (count > best) { delimiter = candidate; best = count; }
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') { field += '"'; index++; } else quoted = false;
      } else field += character;
    } else if (character === '"') quoted = true;
    else if (character === delimiter) { row.push(field); field = ""; }
    else if (character === "\n" || character === "\r") {
      if (character === "\r" && source[index + 1] === "\n") index++;
      row.push(field); field = "";
      if (row.some(cell => cell.trim() !== "")) rows.push(row);
      row = [];
    } else field += character;
  }
  row.push(field);
  if (row.some(cell => cell.trim() !== "")) rows.push(row);
  return rows;
}

// ---------------------------------------------------------------------------
// Platform names: Meta and TikTok are the main channels in Egypt; anything
// else keeps its own name and is never merged into them.
// ---------------------------------------------------------------------------
export type PlatformId = "meta" | "tiktok" | "google" | "snapchat" | "other" | "unknown";

export interface PlatformInfo {
  id: PlatformId;
  label: string;
  raw: string | null;
}

export function platformInfo(raw: string | null | undefined): PlatformInfo {
  const value = String(raw ?? "").trim();
  if (!value) return { id: "unknown", label: "غير محدد", raw: null };
  if (/(?:meta|facebook|instagram|فيس\s*بوك|فيسبوك|ميتا|انستا|إنستا)/iu.test(value)) {
    return { id: "meta", label: "Meta (فيسبوك/إنستجرام)", raw: value };
  }
  if (/(?:tiktok|تيك\s*توك)/iu.test(value)) return { id: "tiktok", label: "TikTok", raw: value };
  if (/(?:google|youtube|جوجل|يوتيوب)/iu.test(value)) return { id: "google", label: "Google/YouTube", raw: value };
  if (/(?:snap|سناب)/iu.test(value)) return { id: "snapchat", label: "Snapchat", raw: value };
  return { id: "other", label: value, raw: value };
}

/** Comparison key for a campaign or customer name; display always keeps the original. */
export function campaignKey(name: string): string {
  return String(name ?? "")
    .normalize("NFKC")
    .replace(/[\u064B-\u0652\u0670\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// Campaign CSV
// ---------------------------------------------------------------------------
const AD_FIELDS = ["platform", "campaign", "spend", "impressions", "clicks", "leads", "sales", "results", "currency"] as const;
type AdField = (typeof AD_FIELDS)[number];

const HEADER_ALIASES: Record<AdField, readonly string[]> = {
  platform: ["platform", "channel", "ad platform", "network", "source", "المنصة", "منصة", "القناة", "قناة", "الشبكة", "المصدر"],
  campaign: ["campaign", "campaign name", "campaign title", "ad set", "adset", "ad group", "group", "الحملة", "اسم الحملة", "المجموعة", "مجموعة الإعلان", "مجموعة الاعلان"],
  spend: ["spend", "amount spent", "cost", "total spent", "total cost", "ad spend", "الإنفاق", "الانفاق", "المصروف", "التكلفة", "المبلغ المنفق", "إجمالي الإنفاق", "اجمالي الانفاق"],
  impressions: ["impressions", "impression", "impr", "الظهور", "مرات الظهور", "عدد الظهور"],
  clicks: ["clicks", "link clicks", "clicks all", "outbound clicks", "unique clicks", "النقرات", "عدد النقرات", "نقرات الرابط", "نقرات"],
  leads: ["leads", "lead", "lead form", "lead form submissions", "العملاء المحتملون", "عملاء محتملين", "الليدز", "ليدز"],
  sales: ["sales", "purchases", "purchase", "orders", "website purchases", "المبيعات", "المشتريات", "الطلبات", "الأوردرات", "الاوردرات"],
  results: ["results", "result", "conversions", "conversion", "messages", "messaging conversations", "النتائج", "النتيجة", "التحويلات", "الرسائل", "المحادثات"],
  currency: ["currency", "currency code", "العملة", "رمز العملة"],
};

function headerKey(value: string): string {
  return String(value ?? "")
    .replace(/^\uFEFF/u, "")
    .trim()
    .toLowerCase()
    .replace(/\([^)]*\)/gu, " ")
    .replace(/[\u064B-\u0652]/gu, "")
    .replace(/[أإآٱ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .replace(/[.():#_/\\-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

const aliasMatches = (field: AdField, cell: string) =>
  HEADER_ALIASES[field].some(alias => headerKey(alias) === headerKey(cell));

export interface AdsCsvMapping {
  platform: string | null;
  campaign: string;
  spend: string;
  impressions: string | null;
  clicks: string | null;
  leads: string | null;
  sales: string | null;
  results: string | null;
  currency: string | null;
}

export interface ParsedCampaignRow {
  platform_raw: string;
  campaign: string;
  spend_egp: number;
  impressions: number | null;
  clicks: number | null;
  leads: number | null;
  sales: number | null;
  results: number | null;
}

export type AdsCsvParseResult =
  | { ok: true; rows: ParsedCampaignRow[]; mapping: AdsCsvMapping; warnings: string[] }
  | { ok: false; reason: "empty" | "no_header" | "missing_columns"; header: string[]; detail: string };

/** Whether a text's first line looks like a campaign export (used to route briefs). */
export function looksLikeCampaignCsv(text: string): boolean {
  const first = String(text ?? "").split(/\r?\n/u)[0] ?? "";
  const cells = first.split(/[,;\t]/u).map(cell => headerKey(cell));
  const has = (field: AdField) => cells.some(cell => HEADER_ALIASES[field].some(alias => headerKey(alias) === cell));
  return has("campaign") && has("spend");
}

/**
 * Reads a campaign export. Header names differ by platform and by language, so
 * they are mapped, never assumed; the mapping is returned with the rows. A
 * non-EGP spend is excluded by name, never converted. A blank count is null.
 */
export function parseAdsCsv(text: string): AdsCsvParseResult {
  const rows = parseCsvRows(text);
  if (!rows.length) return { ok: false, reason: "empty", header: [], detail: "الملف فارغ." };
  const header = rows[0];
  if (header.length < 2) return { ok: false, reason: "no_header", header, detail: "لا يوجد صف عناوين بأعمدة مفهومة." };
  const used = new Set<number>();
  const picked: Partial<Record<AdField, string>> = {};
  for (const field of AD_FIELDS) {
    const index = header.findIndex((cell, position) => !used.has(position) && aliasMatches(field, cell));
    if (index < 0) continue;
    used.add(index);
    picked[field] = header[index];
  }
  if (!picked.campaign || !picked.spend) {
    return {
      ok: false, reason: "missing_columns", header,
      detail: "يلزم عمود اسم الحملة وعمود المصروف على الأقل (مثل campaign و spend).",
    };
  }
  const mapping: AdsCsvMapping = {
    platform: picked.platform ?? null,
    campaign: picked.campaign,
    spend: picked.spend,
    impressions: picked.impressions ?? null,
    clicks: picked.clicks ?? null,
    leads: picked.leads ?? null,
    sales: picked.sales ?? null,
    results: picked.results ?? null,
    currency: picked.currency ?? null,
  };
  const indexOf = (name: string | null) => (name === null ? -1 : header.indexOf(name));
  const at = {
    platform: indexOf(mapping.platform),
    campaign: indexOf(mapping.campaign),
    spend: indexOf(mapping.spend),
    impressions: indexOf(mapping.impressions),
    clicks: indexOf(mapping.clicks),
    leads: indexOf(mapping.leads),
    sales: indexOf(mapping.sales),
    results: indexOf(mapping.results),
    currency: indexOf(mapping.currency),
  };
  // The spend column's own header often carries the currency, e.g. "(USD)".
  const spendHint = detectCurrency(mapping.spend);
  const warnings: string[] = [];
  let hiddenWarnings = 0;
  const warn = (line: string) => {
    if (warnings.length < 20) warnings.push(line);
    else hiddenWarnings++;
  };
  if (spendHint && spendHint !== CURRENCY) {
    warn(`عمود المصروف بعملة ${spendHint} وليس الجنيه المصري (EGP): الصفوف ستُستبعد ولن تُحوَّل. صدّر التقرير بعملة الجنيه المصري.`);
  }
  const parsed: ParsedCampaignRow[] = [];
  for (let line = 1; line < rows.length; line++) {
    const cells = rows[line];
    const cell = (index: number) => (index < 0 ? "" : String(cells[index] ?? "").trim());
    const campaign = cell(at.campaign);
    if (!campaign) { warn(`صف ${line + 1}: اسم الحملة غير متاح، تم تجاهله.`); continue; }
    const currencyCell = at.currency < 0 ? null : detectCurrency(cell(at.currency));
    if (currencyCell && currencyCell !== CURRENCY) {
      warn(`صف ${line + 1} (${campaign}): العملة ${currencyCell} وليست الجنيه المصري (EGP)؛ استُبعد ولم يُحوَّل.`);
      continue;
    }
    const spend = parseSpendCell(cell(at.spend), spendHint ?? currencyCell);
    if (spend.foreign) {
      warn(`صف ${line + 1} (${campaign}): المصروف بعملة ${spend.currency} وليس الجنيه المصري (EGP)؛ استُبعد ولم يُحوَّل.`);
      continue;
    }
    if (spend.egp === null) { warn(`صف ${line + 1} (${campaign}): المصروف غير مفهوم أو سالب، تم تجاهله.`); continue; }
    parsed.push({
      platform_raw: cell(at.platform),
      campaign,
      spend_egp: spend.egp,
      impressions: at.impressions < 0 ? null : parseCountValue(cells[at.impressions]),
      clicks: at.clicks < 0 ? null : parseCountValue(cells[at.clicks]),
      leads: at.leads < 0 ? null : parseCountValue(cells[at.leads]),
      sales: at.sales < 0 ? null : parseCountValue(cells[at.sales]),
      results: at.results < 0 ? null : parseCountValue(cells[at.results]),
    });
  }
  if (hiddenWarnings) warnings.push(`…و${hiddenWarnings} تحذيرًا آخر على صفوف مشابهة.`);
  return { ok: true, rows: parsed, mapping, warnings };
}

// ---------------------------------------------------------------------------
// Metrics: every ratio names the base it divides by, and is unavailable when
// that base is zero or missing.
// ---------------------------------------------------------------------------
export type RatioId = "ctr" | "cpc" | "cpm" | "cpl" | "cps" | "lead_rate" | "sale_rate";
export type RatioBaseId = "impressions" | "clicks" | "leads" | "sales";
export type MetricUnit = "percent" | "egp" | "egp_per_mille";

export const BASE_LABELS: Record<RatioBaseId, string> = {
  impressions: "الظهور",
  clicks: "النقرات",
  leads: "الليدز",
  sales: "المبيعات",
};

export interface RatioBase {
  id: RatioBaseId;
  value: number | null;
  display: string;
}

export interface RatioMetric {
  id: RatioId;
  label_ar: string;
  value: number | null;
  display: string;
  unit: MetricUnit;
  formula: string;
  base: RatioBase;
}

function buildMetric(
  id: RatioId, label: string, unit: MetricUnit, formula: string,
  numerator: number | null, denominator: number | null, baseId: RatioBaseId,
): RatioMetric {
  const value = numerator !== null && denominator !== null && denominator > 0
    ? (unit === "egp_per_mille" ? (numerator / denominator) * 1000 : numerator / denominator)
    : null;
  const display = unit === "percent" ? formatPct(value) : formatEgp(value);
  return {
    id, label_ar: label, value, display, unit, formula,
    base: { id: baseId, value: denominator, display: formatCount(denominator) },
  };
}

/** The metric with its base spelled out: "غير متاح (الليدز = 0)". */
export function metricDisplay(metric: RatioMetric): string {
  if (metric.value !== null) return metric.display;
  if (metric.base.value === null) return `${NOT_AVAILABLE} (عمود ${BASE_LABELS[metric.base.id]} غير موجود)`;
  if (metric.base.value === 0) return `${NOT_AVAILABLE} (${BASE_LABELS[metric.base.id]} = 0، النسبة غير قابلة للحساب)`;
  return NOT_AVAILABLE;
}

export function metricOf(campaign: CampaignAnalysis, id: RatioId): RatioMetric | null {
  return campaign.metrics.find(metric => metric.id === id) ?? null;
}

const ratioValue = (campaign: CampaignAnalysis, id: RatioId): number | null => metricOf(campaign, id)?.value ?? null;

// ---------------------------------------------------------------------------
// CRM rows (kept apart from platform rows)
// ---------------------------------------------------------------------------
export interface CrmAttributionRow {
  tenant_slug: string;
  campaign: string;
  platform?: string | null;
  leads?: number | string | null;
  sales?: number | string | null;
}

export interface CrmBlock {
  available: boolean;
  source: "crm_export";
  leads: number | null;
  sales: number | null;
  cost_per_lead_egp: number | null;
  cost_per_sale_egp: number | null;
  leads_display: string;
  sales_display: string;
  cost_per_lead_display: string;
  cost_per_sale_display: string;
  note: string;
}

function crmBlock(spendEgp: number, leads: number | null, sales: number | null, note?: string): CrmBlock {
  const available = leads !== null || sales !== null;
  const costPerLead = available && leads !== null && leads > 0 ? round2(spendEgp / leads) : null;
  const costPerSale = available && sales !== null && sales > 0 ? round2(spendEgp / sales) : null;
  return {
    available,
    source: "crm_export",
    leads,
    sales,
    cost_per_lead_egp: costPerLead,
    cost_per_sale_egp: costPerSale,
    leads_display: formatCount(leads),
    sales_display: formatCount(sales),
    cost_per_lead_display: formatEgp(costPerLead),
    cost_per_sale_display: formatEgp(costPerSale),
    note: note ?? (available
      ? "أرقام CRM منفصلة عن أرقام المنصة؛ لكل رقم مصدره، ولا يُجمعان في رقم واحد."
      : `غير متاح: لا توجد أرقام CRM مطابقة لهذه الحملة. لا تُقدَّر ولا تُؤخذ من أرقام المنصة.`),
  };
}

export interface AttributionGap {
  platform_sales: number | null;
  crm_sales: number | null;
  /** crm − platform, shown only as a labelled difference; never a blended value. */
  gap_sales: number | null;
  note_ar: string;
}

function attributionGap(platformSales: number | null, crmSales: number | null): AttributionGap {
  const gap = platformSales !== null && crmSales !== null ? crmSales - platformSales : null;
  let note = "غير متاح: الفرق يحتاج رقمين، واحد من المنصة وواحد من CRM.";
  if (gap !== null) {
    note = gap === 0
      ? "العددان متطابقان في هذه الحملة."
      : gap > 0
        ? `CRM يسجل ${gap} أكثر. المنصة قد تفوّت تحويلات لم تُوسم أو تمت خارج أدواتها.`
        : `المنصة تسجل ${Math.abs(gap)} أكثر. غالبًا مشاهدة أو عبر الأجهزة أو نافذة إسناد أوسع؛ CRM يسجل ما تم وسمه فقط.`;
  }
  return { platform_sales: platformSales, crm_sales: crmSales, gap_sales: gap, note_ar: note };
}

// ---------------------------------------------------------------------------
// Campaign analysis
// ---------------------------------------------------------------------------
export type CampaignFlagId =
  | "no_spend" | "no_conversion_tracking" | "unmeasured_sales" | "no_results"
  | "no_attributed_sales" | "zero_clicks" | "costly_leads" | "crm_sales_no_platform"
  | "platform_sales_no_crm" | "crm_gap" | "provisional";

export interface CampaignFlag {
  id: CampaignFlagId;
  label_ar: string;
  detail_ar: string;
}

export interface CampaignAnalysis {
  key: string;
  campaign: string;
  platform: PlatformInfo;
  spend_egp: number;
  spend_display: string;
  /** How many CSV rows were summed into this campaign. */
  rows: number;
  counts: {
    impressions: number | null;
    clicks: number | null;
    leads: number | null;
    sales: number | null;
    results: number | null;
  };
  counts_display: Record<"impressions" | "clicks" | "leads" | "sales" | "results", string>;
  metrics: RatioMetric[];
  crm: CrmBlock;
  attribution: AttributionGap;
  flags: CampaignFlag[];
}

export function isProvisional(campaign: CampaignAnalysis): boolean {
  const impressions = campaign.counts.impressions;
  const outcomes = (campaign.counts.leads ?? 0) + (campaign.counts.sales ?? 0);
  return impressions === null || impressions < MIN_IMPRESSIONS_FOR_VERDICT || outcomes < MIN_RESULTS_FOR_VERDICT;
}

function sumCount(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

function buildCampaignMetrics(input: {
  spend: number; impressions: number | null; clicks: number | null; leads: number | null; sales: number | null;
}): RatioMetric[] {
  const { spend, impressions, clicks, leads, sales } = input;
  return [
    buildMetric("ctr", "نسبة النقر (CTR)", "percent", "النقرات ÷ الظهور", clicks, impressions, "impressions"),
    buildMetric("cpc", "تكلفة النقرة (CPC)", "egp", "المصروف ÷ النقرات", spend, clicks, "clicks"),
    buildMetric("cpm", "تكلفة الألف ظهور (CPM)", "egp_per_mille", "المصروف ÷ الظهور × 1000", spend, impressions, "impressions"),
    buildMetric("cpl", "تكلفة الليد (CPL)", "egp", "المصروف ÷ الليدز", spend, leads, "leads"),
    buildMetric("cps", "تكلفة المبيعة (CPS)", "egp", "المصروف ÷ المبيعات", spend, sales, "sales"),
    buildMetric("lead_rate", "تحويل النقرة إلى ليد", "percent", "الليدز ÷ النقرات", leads, clicks, "clicks"),
    buildMetric("sale_rate", "تحويل الليد إلى مبيعة", "percent", "المبيعات ÷ الليدز", sales, leads, "leads"),
  ];
}

function buildCampaigns(rows: ParsedCampaignRow[]): CampaignAnalysis[] {
  const map = new Map<string, CampaignAnalysis>();
  for (const row of rows) {
    const platform = platformInfo(row.platform_raw);
    const key = platform.id + "::" + campaignKey(row.campaign);
    const existing = map.get(key);
    if (existing) {
      existing.rows++;
      existing.spend_egp = round2(existing.spend_egp + row.spend_egp);
      existing.spend_display = formatEgp(existing.spend_egp);
      existing.counts = {
        impressions: sumCount(existing.counts.impressions, row.impressions),
        clicks: sumCount(existing.counts.clicks, row.clicks),
        leads: sumCount(existing.counts.leads, row.leads),
        sales: sumCount(existing.counts.sales, row.sales),
        results: sumCount(existing.counts.results, row.results),
      };
      existing.metrics = buildCampaignMetrics({
        spend: existing.spend_egp, impressions: existing.counts.impressions, clicks: existing.counts.clicks,
        leads: existing.counts.leads, sales: existing.counts.sales,
      });
      existing.counts_display = displayCounts(existing.counts);
      continue;
    }
    const counts = {
      impressions: row.impressions, clicks: row.clicks, leads: row.leads, sales: row.sales, results: row.results,
    };
    map.set(key, {
      key,
      campaign: row.campaign,
      platform,
      spend_egp: row.spend_egp,
      spend_display: formatEgp(row.spend_egp),
      rows: 1,
      counts,
      counts_display: displayCounts(counts),
      metrics: buildCampaignMetrics({
        spend: row.spend_egp, impressions: row.impressions, clicks: row.clicks, leads: row.leads, sales: row.sales,
      }),
      crm: crmBlock(row.spend_egp, null, null),
      attribution: attributionGap(row.sales, null),
      flags: [],
    });
  }
  return [...map.values()].sort((a, b) => b.spend_egp - a.spend_egp || a.key.localeCompare(b.key));
}

function displayCounts(counts: CampaignAnalysis["counts"]): CampaignAnalysis["counts_display"] {
  return {
    impressions: formatCount(counts.impressions),
    clicks: formatCount(counts.clicks),
    leads: formatCount(counts.leads),
    sales: formatCount(counts.sales),
    results: formatCount(counts.results),
  };
}

// ---------------------------------------------------------------------------
// Attach CRM rows: tenant-filtered, never merged into platform counts
// ---------------------------------------------------------------------------
interface CrmEntry { key: string; platform: PlatformId | null; platformLabel: string; leads: number | null; sales: number | null }

function attachCrm(campaigns: CampaignAnalysis[], crmRows: CrmAttributionRow[], tenantSlug: string, notes: string[]): void {
  const entries: CrmEntry[] = [];
  let otherTenant = 0;
  for (const row of crmRows ?? []) {
    if (String(row?.tenant_slug ?? "") !== tenantSlug) { otherTenant++; continue; }
    const campaign = String(row.campaign ?? "").trim();
    if (!campaign) { notes.push("صف CRM بدون اسم حملة تم تجاهله."); continue; }
    const leads = row.leads === undefined || row.leads === null ? null : parseCountValue(row.leads);
    const sales = row.sales === undefined || row.sales === null ? null : parseCountValue(row.sales);
    if (leads === null && sales === null) { notes.push(`CRM: صف الحملة «${campaign}» بلا أرقام مقروءة، تم تجاهله.`); continue; }
    const platform = row.platform ? platformInfo(row.platform) : null;
    entries.push({
      key: campaignKey(campaign), platform: platform?.id ?? null, platformLabel: platform?.label ?? "",
      leads, sales,
    });
  }
  if (otherTenant) notes.push(`CRM: تم تجاهل ${otherTenant} صفًا لا يخص المستأجر الحالي.`);

  const sameName = new Map<string, CampaignAnalysis[]>();
  for (const campaign of campaigns) {
    const key = campaignKey(campaign.campaign);
    sameName.set(key, [...(sameName.get(key) ?? []), campaign]);
  }
  const unmatched = new Set<string>();
  for (const campaign of campaigns) {
    const key = campaignKey(campaign.campaign);
    const siblings = sameName.get(key) ?? [];
    const samePlatform = (entry: CrmEntry) => entry.platform === campaign.platform.id
      && (entry.platform !== "other" || entry.platformLabel === campaign.platform.label);
    const matching = entries.filter(entry => entry.key === key && (samePlatform(entry) || (entry.platform === null && siblings.length === 1)));
    if (!matching.length) continue;
    let leads: number | null = 0;
    let sales: number | null = 0;
    for (const entry of matching) {
      leads = leads === null || entry.leads === null ? null : leads + entry.leads;
      sales = sales === null || entry.sales === null ? null : sales + entry.sales;
    }
    campaign.crm = crmBlock(campaign.spend_egp, leads, sales);
    campaign.attribution = attributionGap(campaign.counts.sales, campaign.crm.sales);
  }
  for (const entry of entries) {
    const knowsCampaign = campaigns.some(campaign => campaignKey(campaign.campaign) === entry.key);
    if (!knowsCampaign) unmatched.add(entry.key);
  }
  if (unmatched.size) notes.push(`CRM: ${unmatched.size} حملة في ملف CRM غير موجودة في ملف الإعلانات، تم تجاهلها.`);
  const ambiguous = [...entries].filter(entry => entry.platform === null && (sameName.get(entry.key)?.length ?? 0) > 1);
  if (ambiguous.length) notes.push("CRM: اسم حملة موجود على أكثر من منصة وصف CRM لم يحدد المنصة؛ لم يُنسب الرقم لأي منهما.");
}

// ---------------------------------------------------------------------------
// Flags, rankings and recommendations
// ---------------------------------------------------------------------------
function buildFlags(campaign: CampaignAnalysis, costly: boolean, cplMedian: number | null): CampaignFlag[] {
  const flags: CampaignFlag[] = [];
  const { spend_egp: spend, counts, crm } = campaign;
  const add = (id: CampaignFlagId, label: string, detail: string) => flags.push({ id, label_ar: label, detail_ar: detail });
  if (spend <= 0) add("no_spend", "بدون مصروف", "الحملة بلا مصروف في الملف؛ لا حكم على أدائها.");
  if (counts.leads === null && counts.sales === null) {
    add("no_conversion_tracking", "مفيش تتبع تحويلات",
      `المصروف ${formatEgp(spend)}، لكن مفيش عمود ليدز ولا مبيعات. النقرات مش نتائج: أضف حدث تحويل في المنصة قبل أي قرار ميزانية.`);
  } else if (counts.sales === null) {
    add("unmeasured_sales", "المبيعات غير متاحة",
      "الليدز موجودة، لكن عمود المبيعات غير متاح: لا نحكم على المبيعات ولا نفترض أنها صفر.");
  }
  if (spend > 0 && counts.leads === 0 && counts.sales === 0) {
    add("no_results", "مصروف بدون أي نتيجة مسجلة",
      `صُرف ${formatEgp(spend)} ومفيش ليدز ولا مبيعات مسجلة على المنصة. راجع التتبع قبل الحكم؛ النقرات ليست نتائج.`);
  }
  if (spend > 0 && counts.sales === 0) {
    const crmPart = crm.available && crm.sales !== null
      ? ` CRM يسجل ${formatCount(crm.sales)} مبيعة للحملة، والفرق في الإسناد لا في الحملة.`
      : "";
    add("no_attributed_sales", "مفيش مبيعات منسوبة",
      `المصروف ${formatEgp(spend)} ومفيش مبيعات مسجلة على المنصة. هذا ليس 0 ROI: الـROI يحتاج إيرادًا، وأرقام المنصة وCRM لا تُجمع.${crmPart}`);
  }
  if (spend > 0 && counts.impressions !== null && counts.impressions > 0 && counts.clicks === 0) {
    add("zero_clicks", "ظهور بدون نقرات", "فيه ظهور لكن صفر نقرات: راجع الإعلان نفسه والجمهور.");
  }
  if (costly) {
    add("costly_leads", "تكلفة ليد عالية",
      `تكلفة الليد ${formatEgp(ratioValue(campaign, "cpl"))} مقابل متوسط منصتك ${formatEgp(cplMedian)}: أغلى 40% أو أكثر. لا تزد الميزانية هنا.`);
  }
  if (crm.available && (crm.sales ?? 0) > 0 && (counts.sales ?? 0) === 0) {
    add("crm_sales_no_platform", "CRM عنده مبيعات والمنصة لأ",
      `CRM يسجل ${formatCount(crm.sales)} مبيعة والمنصة صفر: صلّح الإسناد أو الـUTM قبل تقليل الميزانية.`);
  }
  if (crm.available && counts.sales !== null && counts.sales > 0 && crm.sales === 0) {
    add("platform_sales_no_crm", "المنصة عندها مبيعات وCRM لأ",
      "تأكد أن المبيعات دي متوسمة في CRM؛ وإلا فالرقم على المنصة وحده.");
  }
  if (campaign.attribution.gap_sales !== null && campaign.attribution.gap_sales !== 0) {
    add("crm_gap", "فرق إسناد بين المنصة وCRM",
      `المنصة ${formatCount(campaign.attribution.platform_sales)} وCRM ${formatCount(campaign.attribution.crm_sales)}. ${campaign.attribution.note_ar}`);
  }
  if (isProvisional(campaign)) {
    add("provisional", "بيانات قليلة",
      `أقل من ${MIN_IMPRESSIONS_FOR_VERDICT} ظهور أو ${MIN_RESULTS_FOR_VERDICT} نتيجة: الترتيب مؤقت ولا يبرر تغيير ميزانية.`);
  }
  return flags;
}

function markFlags(campaigns: CampaignAnalysis[]): void {
  const costsByPlatform = new Map<PlatformId, number[]>();
  for (const campaign of campaigns) {
    const cpl = ratioValue(campaign, "cpl");
    if (cpl === null || (campaign.counts.leads ?? 0) <= 0) continue;
    costsByPlatform.set(campaign.platform.id, [...(costsByPlatform.get(campaign.platform.id) ?? []), cpl]);
  }
  const medians = new Map<PlatformId, number>();
  for (const [platform, costs] of costsByPlatform) {
    if (costs.length >= 2) {
      const value = median(costs);
      if (value !== null) medians.set(platform, value);
    }
  }
  for (const campaign of campaigns) {
    const cplMedian = medians.get(campaign.platform.id) ?? null;
    const cpl = ratioValue(campaign, "cpl");
    const costly = cplMedian !== null && cpl !== null && cpl > cplMedian * HIGH_COST_FACTOR;
    campaign.flags = buildFlags(campaign, costly, cplMedian);
  }
}

export interface RankedCampaign {
  campaign: string;
  platform: string;
  source: "platform" | "crm";
  kind: "winner" | "crm_winner" | "no_results" | "no_sales" | "unmeasured";
  spend_egp: number;
  spend_display: string;
  value_egp: number | null;
  value_display: string;
  sales: number | null;
  leads: number | null;
  provisional: boolean;
  reason_ar: string;
}

export interface AdsRankings {
  winners: RankedCampaign[];
  crm_best: RankedCampaign[];
  waste: RankedCampaign[];
  unmeasured: RankedCampaign[];
  notes: string[];
}

function ranked(campaign: CampaignAnalysis, input: {
  source: "platform" | "crm"; kind: RankedCampaign["kind"]; value: number | null; reason: string;
}): RankedCampaign {
  return {
    campaign: campaign.campaign,
    platform: campaign.platform.label,
    source: input.source,
    kind: input.kind,
    spend_egp: campaign.spend_egp,
    spend_display: campaign.spend_display,
    value_egp: input.value,
    value_display: formatEgp(input.value),
    sales: input.source === "crm" ? campaign.crm.sales : campaign.counts.sales,
    leads: input.source === "crm" ? campaign.crm.leads : campaign.counts.leads,
    provisional: isProvisional(campaign),
    reason_ar: input.reason,
  };
}

function buildRankings(campaigns: CampaignAnalysis[]): AdsRankings {
  const notes: string[] = [];
  const winners = campaigns
    .filter(campaign => (campaign.counts.sales ?? 0) > 0)
    .map(campaign => ranked(campaign, {
      source: "platform", kind: "winner", value: ratioValue(campaign, "cps"),
      reason: `${formatCount(campaign.counts.sales)} مبيعة بتكلفة ${formatEgp(ratioValue(campaign, "cps"))} للمبيعة (أرقام المنصة).`,
    }))
    .sort((a, b) => (a.value_egp ?? Infinity) - (b.value_egp ?? Infinity) || (b.sales ?? 0) - (a.sales ?? 0));
  if (!winners.length) notes.push("مفيش حملة بمبيعات مسجلة على المنصة؛ مش هنسمي فائز من النقرات.");
  if (winners.some(winner => winner.provisional)) notes.push("بعض الفائزين بأرقام قليلة: الترتيب مؤقت.");

  const crmBest = campaigns
    .filter(campaign => campaign.crm.available && (campaign.crm.sales ?? 0) > 0)
    .map(campaign => ranked(campaign, {
      source: "crm", kind: "crm_winner", value: campaign.crm.cost_per_sale_egp,
      reason: `CRM: ${formatCount(campaign.crm.sales)} مبيعة بتكلفة ${formatEgp(campaign.crm.cost_per_sale_egp)} (المصروف من المنصة، النتيجة من CRM).`,
    }))
    .sort((a, b) => (a.value_egp ?? Infinity) - (b.value_egp ?? Infinity));

  const waste = campaigns.flatMap(campaign => {
    const { spend_egp: spend, counts, crm } = campaign;
    if (spend <= 0) return [];
    if (counts.leads !== null && counts.sales !== null && counts.leads === 0 && counts.sales === 0) {
      return [ranked(campaign, {
        source: "platform", kind: "no_results", value: spend,
        reason: `مصروف ${formatEgp(spend)} بدون ليدز ولا مبيعات مسجلة على المنصة.`,
      })];
    }
    if (counts.sales === 0 && (counts.leads ?? 0) > 0 && (!crm.available || crm.sales === 0)) {
      return [ranked(campaign, {
        source: "platform", kind: "no_sales", value: spend,
        reason: `${formatCount(counts.leads)} ليد ومفيش مبيعات منسوبة على المنصة${crm.available ? " ولا في CRM" : " (CRM غير متاح)"}. المصروف ${formatEgp(spend)}، وده ليس 0 ROI.`,
      })];
    }
    return [];
  }).sort((a, b) => (a.kind === b.kind ? b.spend_egp - a.spend_egp : a.kind === "no_results" ? -1 : 1));

  const unmeasured = campaigns
    .filter(campaign => campaign.spend_egp > 0 && (campaign.counts.leads === null || campaign.counts.sales === null))
    .map(campaign => ranked(campaign, {
      source: "platform", kind: "unmeasured", value: null,
      reason: `مصروف ${formatEgp(campaign.spend_egp)} بدون قياس كامل: لا نحكم ولا نسميه هدرًا. أضف التتبع أولًا.`,
    }))
    .sort((a, b) => b.spend_egp - a.spend_egp);
  if (unmeasured.length) notes.push(`${unmeasured.length} حملة عليها مصروف بدون قياس كامل — ليست هدرًا مؤكدًا وليست فوزًا.`);
  return { winners, crm_best: crmBest, waste, unmeasured, notes };
}

export type RecommendationAction =
  | "pause" | "reduce_budget" | "increase_budget_conditional" | "fix_tracking"
  | "check_sales_followup" | "keep";

export interface ApprovalTaskDraft {
  tenant_slug: string;
  role: typeof ADS_TASK_ROLE;
  state: "review";
  brief: string;
  result: string;
  idempotency_key: string;
}

export interface ChangeRecommendation {
  id: string;
  campaign: string;
  platform: string;
  action: RecommendationAction;
  title_ar: string;
  why_ar: string;
  spend_now_egp: number;
  spend_now_display: string;
  spend_after_egp: number | null;
  spend_after_display: string;
  delta_egp: number | null;
  delta_display: string;
  impact_ar: string;
  watch_ar: string;
  approval_required: true;
  execution: "owner_in_ads_manager";
  approval_task: ApprovalTaskDraft;
}

interface RecommendationSeed {
  action: RecommendationAction;
  title_ar: string;
  why_ar: string;
  spend_after_egp: number | null;
  impact_ar: string;
  watch_ar: string;
}

const ACTION_RANK: Record<RecommendationAction, number> = {
  pause: 0, reduce_budget: 1, fix_tracking: 2, check_sales_followup: 3, increase_budget_conditional: 4, keep: 5,
};

function renderApprovalBlock(rec: Omit<ChangeRecommendation, "approval_task">): string {
  return [
    `التغيير: ${rec.title_ar}`,
    `الحملة: ${rec.campaign} — ${rec.platform}`,
    `المصروف الحالي: ${rec.spend_now_display} عن فترة التقرير`,
    `بعد التغيير: ${rec.spend_after_display}`,
    `الصافي: ${rec.delta_display}`,
    `الأثر المتوقع: ${rec.impact_ar}`,
    `ما يجب مراقبته: ${rec.watch_ar}`,
    "التنفيذ: يدوي من Ads Manager بعد الموافقة. ميزان لا يكتب في حساب الإعلانات ولا يغيّر الميزانية.",
    "الموافقة؟",
  ].join("\n");
}

function makeRecommendation(tenantSlug: string, campaign: CampaignAnalysis, seed: RecommendationSeed): ChangeRecommendation {
  const delta = seed.spend_after_egp === null ? null : round2(seed.spend_after_egp - campaign.spend_egp);
  const base: Omit<ChangeRecommendation, "approval_task"> = {
    id: `${seed.action}:${campaign.platform.id}:${campaignKey(campaign.campaign)}`,
    campaign: campaign.campaign,
    platform: campaign.platform.label,
    action: seed.action,
    title_ar: seed.title_ar,
    why_ar: seed.why_ar,
    spend_now_egp: campaign.spend_egp,
    spend_now_display: formatEgp(campaign.spend_egp),
    spend_after_egp: seed.spend_after_egp,
    spend_after_display: seed.spend_after_egp === null ? NOT_AVAILABLE : formatEgp(seed.spend_after_egp),
    delta_egp: delta,
    delta_display: delta === null ? NOT_AVAILABLE : (delta > 0 ? "+" : "") + formatEgp(delta),
    impact_ar: seed.impact_ar,
    watch_ar: seed.watch_ar,
    approval_required: true,
    execution: "owner_in_ads_manager",
  };
  return {
    ...base,
    approval_task: {
      tenant_slug: tenantSlug,
      role: ADS_TASK_ROLE,
      state: "review",
      brief: `ad-manager: ${base.title_ar} — ${base.delta_display} عن فترة التقرير`,
      result: renderApprovalBlock(base),
      idempotency_key: `${base.id}:${base.spend_now_egp}:${base.spend_after_egp ?? "none"}`,
    },
  };
}

function buildRecommendations(tenantSlug: string, campaigns: CampaignAnalysis[]): ChangeRecommendation[] {
  const seeds: Array<{ campaign: CampaignAnalysis; seed: RecommendationSeed }> = [];
  for (const campaign of campaigns) {
    const flags = new Set(campaign.flags.map(flag => flag.id));
    const spend = campaign.spend_egp;
    const cpl = ratioValue(campaign, "cpl");
    const cps = ratioValue(campaign, "cps");
    const reduced = round2(spend * (1 - MAX_BUDGET_STEP));
    const increased = round2(spend * (1 + MAX_BUDGET_STEP));

    if (flags.has("no_conversion_tracking")) {
      seeds.push({
        campaign,
        seed: {
          action: "fix_tracking",
          title_ar: `إضافة تتبع تحويلات لحملة «${campaign.campaign}» قبل أي قرار ميزانية`,
          why_ar: `صُرف ${formatEgp(spend)} ومفيش ليدز ولا مبيعات مقروءة من الملف؛ النقرات ليست نتيجة.`,
          spend_after_egp: spend,
          impact_ar: "لا تغيير في الميزانية. بعد إضافة حدث التحويل والانتظار 30 يومًا تصبح هناك نتيجة تُقاس.",
          watch_ar: "ظهور عمود الليدز أو المبيعات في التصدير القادم، ثم تكلفة الليد.",
        },
      });
      continue;
    }
    if (flags.has("no_results") && !flags.has("provisional")) {
      seeds.push({
        campaign,
        seed: {
          action: "pause",
          title_ar: `إيقاف حملة «${campaign.campaign}» مؤقتًا على ${campaign.platform.label}`,
          why_ar: `مصروف ${formatEgp(spend)} بدون ليدز ولا مبيعات مسجلة، وفيه بيانات كافية للحكم.`,
          spend_after_egp: 0,
          impact_ar: `توفير ${formatEgp(spend)} عن فترة التقرير. لا توجد نتائج مسجلة تُفقد، لكن هذا لا يعني عدم وجود أثر غير متتبع. أعدها بعد إصلاح التتبع أو الاستهداف.`,
          watch_ar: "أي اتصالات أو رسائل غير متتبعة خلال أسبوعين بعد الإيقاف.",
        },
      });
      continue;
    }
    if (flags.has("crm_sales_no_platform")) {
      seeds.push({
        campaign,
        seed: {
          action: "keep",
          title_ar: `الإبقاء على «${campaign.campaign}» وإصلاح الإسناد`,
          why_ar: `CRM يسجل ${formatCount(campaign.crm.sales)} مبيعة والمنصة صفر؛ تقليل الميزانية الآن يقطع مبيعات حقيقية.`,
          spend_after_egp: spend,
          impact_ar: "لا تغيير في الميزانية. المطلوب وسم المبيعات في المنصة أو مراجعة الـUTM.",
          watch_ar: "ظهور المبيعات في تقرير المنصة خلال أسبوعين.",
        },
      });
      continue;
    }
    if (flags.has("no_attributed_sales")) {
      if (flags.has("costly_leads") && !flags.has("provisional")) {
        seeds.push({
          campaign,
          seed: {
            action: "reduce_budget",
            title_ar: `تقليل ميزانية «${campaign.campaign}» بنسبة ${Math.round(MAX_BUDGET_STEP * 100)}%`,
            why_ar: `تكلفة الليد ${formatEgp(cpl)} أغلى 40% من متوسط منصتك، ومفيش مبيعات منسوبة.`,
            spend_after_egp: reduced,
            impact_ar: `توفير ${formatEgp(round2(spend - reduced))} عن فترة التقرير.`,
            watch_ar: "تكلفة الليد وتكلفة المبيعة لمدة أسبوعين.",
          },
        });
      } else {
        seeds.push({
          campaign,
          seed: {
            action: "check_sales_followup",
            title_ar: `مراجعة متابعة مبيعات «${campaign.campaign}» قبل تغيير الميزانية`,
            why_ar: `${formatCount(campaign.counts.leads)} ليد بتكلفة ${formatEgp(cpl)}، ومفيش مبيعات منسوبة (المنصة أو CRM).`,
            spend_after_egp: spend,
            impact_ar: "لا تغيير في الميزانية. المشكلة قد تكون في المتابعة أو التسجيل، لا في الإعلان.",
            watch_ar: "حالة الليدز في CRM وتوسيم المبيعات خلال أسبوعين.",
          },
        });
      }
      continue;
    }
    if ((campaign.counts.sales ?? 0) > 0 && !flags.has("provisional") && !flags.has("costly_leads")) {
      seeds.push({
        campaign,
        seed: {
          action: "increase_budget_conditional",
          title_ar: `زيادة ميزانية «${campaign.campaign}» بنسبة ${Math.round(MAX_BUDGET_STEP * 100)}% بعد التحقق`,
          why_ar: `${formatCount(campaign.counts.sales)} مبيعة بتكلفة ${formatEgp(cps)} للمبيعة، وهي أفضل أرقام مسجلة في الملف.`,
          spend_after_egp: increased,
          impact_ar: `زيادة ${formatEgp(round2(increased - spend))}.${cps !== null && cps > 0 ? ` تقديريًا ${Math.round((increased - spend) / cps) || "أقل من"} مبيعة إضافية لو بقيت التكلفة ثابتة.` : ""} مشروطة: لا تزد إلا لو الحملة شغالة 30 يومًا والـfrequency أقل من 3؛ غير ذلك الجمهور بيشبع.`,
          watch_ar: "تكلفة المبيعة أسبوعين: لو طلعت 15% فوق الرقم الحالي، ارجع للميزانية القديمة.",
        },
      });
      continue;
    }
    if (flags.has("costly_leads")) {
      seeds.push({
        campaign,
        seed: {
          action: "reduce_budget",
          title_ar: `تقليل ميزانية «${campaign.campaign}» بنسبة ${Math.round(MAX_BUDGET_STEP * 100)}%`,
          why_ar: `تكلفة الليد ${formatEgp(cpl)} أغلى 40% من متوسط منصتك.`,
          spend_after_egp: reduced,
          impact_ar: `توفير ${formatEgp(round2(spend - reduced))} عن فترة التقرير.`,
          watch_ar: "تكلفة الليد لمدة أسبوعين.",
        },
      });
    }
  }
  return seeds
    .sort((a, b) => ACTION_RANK[a.seed.action] - ACTION_RANK[b.seed.action] || b.campaign.spend_egp - a.campaign.spend_egp)
    .map(item => makeRecommendation(tenantSlug, item.campaign, item.seed));
}

// ---------------------------------------------------------------------------
// Arabic ad copy: Egyptian dialect, text only, and no invented fact
// ---------------------------------------------------------------------------
export interface AdCopyBrief {
  product: string;
  audience?: string | null;
  area?: string | null;
  pain?: string | null;
  offer?: string | null;
  price_egp?: number | string | null;
  phone?: string | null;
  brand?: string | null;
  cta?: string | null;
}

export interface AdCopyVariant {
  id: "A" | "B" | "C";
  tests_ar: string;
  headline: string;
  body: string;
  cta: string;
  word_count: number;
  placeholders: string[];
}

export interface CreativeBrief {
  message: string;
  formats: string[];
  visual: string;
  on_art: string[];
  avoid: string[];
  brand: string | null;
}

export interface AdCopyDraft {
  variants: AdCopyVariant[];
  creative: CreativeBrief | null;
  notes: string[];
}

const COPY_KEYS: Array<[string, keyof AdCopyBrief]> = [
  ["المنتج", "product"], ["الخدمة", "product"], ["product", "product"], ["service", "product"],
  ["العرض", "offer"], ["offer", "offer"],
  ["السعر", "price_egp"], ["price", "price_egp"],
  ["الجمهور", "audience"], ["audience", "audience"],
  ["المنطقة", "area"], ["area", "area"],
  ["المشكلة", "pain"], ["pain", "pain"],
  ["التليفون", "phone"], ["phone", "phone"],
  ["البراند", "brand"], ["brand", "brand"],
  ["الدعوة", "cta"], ["cta", "cta"], ["call to action", "cta"],
];

/** Reads lines like "المنتج: تكييف سيارات" from an owner brief. */
export function parseCopyBrief(text: string): AdCopyBrief {
  const brief: AdCopyBrief = { product: "" };
  const free: string[] = [];
  const map = new Map(COPY_KEYS.map(([key, field]) => [headerKey(key), field]));
  for (const line of String(text ?? "").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([^:：]{1,40})[:：](.*)$/u);
    const field = match ? map.get(headerKey(match[1])) : undefined;
    if (match && field) {
      const value = match[2].trim();
      if (value) (brief as unknown as Record<string, string>)[field] = value;
    } else free.push(trimmed);
  }
  if (!brief.product && free.length) brief.product = free.join(" ").slice(0, 160);
  return brief;
}

function placeholdersIn(text: string): string[] {
  return [...new Set(text.match(/\[[^\]]+\]/gu) ?? [])];
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/u).filter(Boolean).length;
}

/** Three variants, each testing one different thing. Facts come only from the brief. */
export function draftAdCopy(brief: AdCopyBrief): AdCopyDraft {
  const notes: string[] = [];
  const product = String(brief.product ?? "").trim();
  if (!product) {
    return { variants: [], creative: null, notes: ["محتاج اسم المنتج أو الخدمة. اكتب «المنتج: …» والعرض والسعر لو موجودين."] };
  }
  const area = brief.area?.trim() || null;
  const pain = brief.pain?.trim() || null;
  const offer = brief.offer?.trim() || null;
  const phone = brief.phone?.trim() || null;
  const audience = brief.audience?.trim() || null;
  const ctaGiven = brief.cta?.trim() || null;
  const priceRead = brief.price_egp === undefined || brief.price_egp === null || brief.price_egp === ""
    ? null : parseSpendCell(brief.price_egp, CURRENCY);
  const price = priceRead && !priceRead.foreign ? priceRead.egp : null;
  if (priceRead?.foreign) notes.push(`السعر بعملة ${priceRead.currency} وليس الجنيه المصري (EGP): لم يُستخدم ولم يُحوَّل.`);
  if (brief.price_egp !== undefined && brief.price_egp !== null && brief.price_egp !== "" && priceRead?.unreadable) {
    notes.push("السعر غير مفهوم: لم يُستخدم رقم.");
  }
  const priceText = price !== null ? `${formatPlainNumber(price)} جنيه` : "[السعر]";

  const seeds: Array<Omit<AdCopyVariant, "word_count" | "placeholders">> = [
    {
      id: "A",
      tests_ar: "العرض: إيه اللي بتوعد بيه",
      headline: offer ?? `${product}${price !== null ? ` بـ${priceText}` : ""}`,
      body: [
        `${product}${area ? ` في ${area}` : ""}${audience ? ` لـ${audience}` : ""}.`,
        offer ? `${offer}.` : "[العرض].",
        pain ? `لو ${pain}، ده الحل.` : "",
        phone ? `كلمنا على ${phone}.` : "ابعت لنا رسالة.",
      ].filter(Boolean).join(" "),
      cta: ctaGiven ?? "اعرف أكتر",
    },
    {
      id: "B",
      tests_ar: "الزاوية: المشكلة اللي بتوجع",
      headline: pain ? `${pain}؟` : `محتاج ${product}؟`,
      body: [
        pain ? `لو ${pain}،` : `لو محتاج ${product}،`,
        `${pain ? product : "إحنا بنقدم " + product}${offer ? ` ${offer}` : ""}${price !== null ? ` بـ${priceText}` : ""}.`,
        area ? `خدمة في ${area}.` : "",
        phone ? `كلمنا على ${phone}.` : "",
      ].filter(Boolean).join(" "),
      cta: ctaGiven ?? "كلمنا",
    },
    {
      id: "C",
      tests_ar: "الشكل: سؤال قصير",
      headline: `${product}${area ? ` في ${area}` : ""}؟`,
      body: [
        price !== null ? `${priceText}.` : "",
        offer ? `${offer}.` : "",
        `ابعت رسالة${area ? ` وإحنا في ${area}` : ""} ونرد عليك.`,
      ].filter(Boolean).join(" "),
      cta: ctaGiven ?? "ابعت رسالة",
    },
  ];
  const variants: AdCopyVariant[] = seeds.map(variant => ({
    ...variant,
    word_count: wordCount(variant.body),
    placeholders: placeholdersIn(variant.headline + " " + variant.body),
  }));

  const longBodies = variants.filter(variant => variant.word_count > 40);
  if (longBodies.length) notes.push("بعض النصوص أطول من 40 كلمة؛ اختصرها لو المساحة صغيرة.");
  notes.push("دي مسودات نصية فقط: مفيش أداة تصميم (Canva) في ميزان، والبريّف هو التسليم.");
  notes.push("أي حقل بين أقواس لازم المالك يملاه؛ لم نخترع سعرًا أو ضمانًا أو وعدًا.");
  notes.push("السعر في نص الإعلان مكتوب بالجنيه بشكل طبيعي؛ التقرير المالي يكتب «جنيه مصري (EGP)».");

  return {
    variants,
    creative: {
      message: pain ?? offer ?? product,
      formats: ["1080×1080 للتغذية (مربع)", "1080×1920 للستوري والريلز وTikTok"],
      visual: "صورة حقيقية من الشغل أو المنتج نفسه، إضاءة طبيعية، من غير صور ستوك مبتسمة.",
      on_art: [variants[0].headline, price !== null ? priceText : "[السعر]"],
      avoid: ["صور ستوك عامة", "أرقام أو وعود غير موجودة في البريّف", "قبل/بعد طبي لو مش مسموح"],
      brand: brief.brand?.trim() || null,
    },
    notes,
  };
}

// ---------------------------------------------------------------------------
// Analysis entry point
// ---------------------------------------------------------------------------
export interface AdsSource {
  id: string;
  label: string;
  status: "used" | "unavailable" | "excluded";
  note: string;
}

export interface AdsManagerInput {
  csv?: string;
  crm?: CrmAttributionRow[];
  copy_brief?: AdCopyBrief;
  as_of?: string;
  /** Opens one company_tasks approval row per change; off unless asked. */
  open_approval_tasks?: boolean;
}

export interface AdsAnalysis {
  tenant_slug: string;
  as_of: string;
  currency: typeof CURRENCY;
  timezone: typeof TIME_ZONE;
  platforms: string[];
  campaigns: CampaignAnalysis[];
  rankings: AdsRankings;
  recommendations: ChangeRecommendation[];
  sources: AdsSource[];
  notes: string[];
  roi_note: string;
}

export function analyzeAds(tenantSlug: string, input: AdsManagerInput = {}, now: Date = new Date()): AdsAnalysis {
  assertTenant(tenantSlug);
  const asOf = isoDay(input.as_of) ?? cairoToday(now);
  const notes: string[] = [];
  const sources: AdsSource[] = [];
  let campaigns: CampaignAnalysis[] = [];

  const csv = String(input.csv ?? "");
  if (csv.trim()) {
    const parsed = parseAdsCsv(csv);
    if (!parsed.ok) {
      notes.push(`ملف الإعلانات لم يُقرأ: ${parsed.detail}`);
      sources.push({ id: "campaign_csv", label: "ملف حملات (CSV)", status: "excluded", note: parsed.detail });
    } else {
      notes.push(...parsed.warnings);
      const unmarked = parsed.rows.length > 0 && detectCurrency(parsed.mapping.spend) === null;
      if (unmarked) notes.push("عمود المصروف بلا عملة مكتوبة: قُرئت المبالغ كجنيه مصري (EGP)، وهي عملة المنشأة. أي تصدير بعملة أخرى لازم يتحول لعملة الجنيه من المنصة نفسها.");
      campaigns = buildCampaigns(parsed.rows);
      for (const campaign of campaigns) {
        if (campaign.rows > 1) notes.push(`الحملة «${campaign.campaign}» ظهرت في ${campaign.rows} صفوف: جُمعت الأرقام، وأي رقم ناقص في صف واحد يجعل الإجمالي غير متاح.`);
      }
      sources.push({
        id: "campaign_csv", label: "ملف حملات (CSV)",
        status: parsed.rows.length ? "used" : "unavailable",
        note: parsed.rows.length
          ? `${parsed.rows.length} صفًا من ${campaigns.length} حملة. الفترة غير مكتوبة في الملف؛ الأرقام لفترة التصدير كما هي.`
          : "الملف مقروء لكن مفيش صف صالح فيه.",
      });
    }
  } else {
    sources.push({ id: "campaign_csv", label: "ملف حملات (CSV)", status: "unavailable", note: "لم يُرفع ملف تصدير حملات في هذا التشغيل." });
  }

  if (campaigns.length) {
    if ((input.crm ?? []).length) {
      const before = campaigns.filter(campaign => campaign.crm.available).length;
      attachCrm(campaigns, input.crm ?? [], tenantSlug, notes);
      const after = campaigns.filter(campaign => campaign.crm.available).length;
      sources.push({
        id: "crm", label: "أرقام CRM",
        status: after > before ? "used" : "unavailable",
        note: after > before
          ? `${after} حملة لها أرقام CRM مطابقة. الأرقام منفصلة عن المنصة ولا تُجمع معها.`
          : "أرقام CRM مرفوعة لكن مفيش حملة مطابقة؛ لا تُقدَّر ولا تُنسب.",
      });
    } else {
      sources.push({
        id: "crm", label: "أرقام CRM", status: "unavailable",
        note: "لم تُمرَّر أرقام CRM. طبقة الأعمال في ميزان فيها الفرص لكن بدون حقل حملة، فلا تُنسب الفرصة لحملة تلقائيًا.",
      });
    }
    markFlags(campaigns);
  } else {
    sources.push({ id: "crm", label: "أرقام CRM", status: "unavailable", note: "لا حملات لقراءتها مع CRM." });
  }

  sources.push({
    id: "ads_api", label: "ربط حساب الإعلانات", status: "unavailable",
    note: "مفيش ربط API لحساب إعلانات في ميزان. القراءة من ملف التصدير فقط، وميزان لا يغيّر ميزانية أو يوقف إعلان.",
  });

  const rankings = buildRankings(campaigns);
  const recommendations = buildRecommendations(tenantSlug, campaigns);
  const platforms = [...new Set(campaigns.map(campaign => campaign.platform.label))];
  if (!campaigns.length && !input.copy_brief) notes.push("مفيش حملات مقروءة: ارفع CSV من إدارة إعلانات Meta أو TikTok.");

  return {
    tenant_slug: tenantSlug,
    as_of: asOf,
    currency: CURRENCY,
    timezone: TIME_ZONE,
    platforms,
    campaigns,
    rankings,
    recommendations,
    sources,
    notes: [...new Set(notes)],
    roi_note: ROI_NOTE,
  };
}

// ---------------------------------------------------------------------------
// D1: the approval gate only. No ad write exists in this module.
// ---------------------------------------------------------------------------
export interface AdsStatement {
  bind(...values: unknown[]): AdsStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}
export interface AdsDb { prepare(sql: string): AdsStatement }
export interface AdsEnv { DB: AdsDb }

export interface AdsApprovalTaskRow {
  id: string;
  state: string;
  brief: string;
  result: string | null;
  created_at: number;
}

export interface ApprovalReceipt {
  ok: boolean;
  id: string | null;
  detail: string;
}

const ADS_TASK_ID = /^ads-[a-f0-9]{40}$/u;

function isMissingTable(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return /no such (?:table|column|index)/iu.test(message) || /has no column named/iu.test(message);
}

async function taskId(tenantSlug: string, idempotencyKey: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(["ad-manager-v1", tenantSlug, idempotencyKey])),
  );
  return "ads-" + Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 40);
}

/**
 * Opens the approval task for one recommended change: a company_tasks row in
 * state 'review'. It is not an ad-account write and not an approval by itself;
 * the owner still decides, and makes the change in Ads Manager.
 */
export async function openApprovalTask(env: AdsEnv, tenantSlug: string, draft: ApprovalTaskDraft): Promise<ApprovalReceipt> {
  assertTenant(tenantSlug);
  if (draft.tenant_slug !== tenantSlug) throw new Error("tenant_mismatch");
  const id = await taskId(tenantSlug, draft.idempotency_key);
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result) VALUES (?,?,?,?, 'review', ?)`,
    ).bind(id, tenantSlug, ADS_TASK_ROLE, draft.brief.slice(0, 500), draft.result.slice(0, 8000)).run();
    const saved = await env.DB.prepare(`SELECT id,state FROM company_tasks WHERE id=? AND tenant_slug=?`)
      .bind(id, tenantSlug).first<{ id: string; state: string }>();
    if (!saved) return { ok: false, id: null, detail: "طلب الموافقة لم يُسجل؛ أعد المحاولة." };
    return {
      ok: saved.state === "review", id: saved.id,
      detail: saved.state === "review" ? "طلب موافقة مفتوح (review)." : `طلب الموافقة في حالة ${saved.state}.`,    };
  } catch (error) {
    if (isMissingTable(error)) return { ok: false, id: null, detail: "جدول المهام غير متاح: لم يُنشأ طلب موافقة." };
    throw error;
  }
}

/** One approval task, only for the calling tenant. Another tenant's id is null. */
export async function readApprovalTask(env: AdsEnv, tenantSlug: string, id: string): Promise<AdsApprovalTaskRow | null> {
  assertTenant(tenantSlug);
  if (typeof id !== "string" || !ADS_TASK_ID.test(id)) return null;
  try {
    return await env.DB.prepare(`SELECT id,state,brief,result,created_at FROM company_tasks
      WHERE id=? AND tenant_slug=? AND role=?`).bind(id, tenantSlug, ADS_TASK_ROLE).first<AdsApprovalTaskRow>();
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

export async function listApprovalTasks(env: AdsEnv, tenantSlug: string, limit = 10): Promise<AdsApprovalTaskRow[]> {
  assertTenant(tenantSlug);
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 10;
  try {
    const rows = await env.DB.prepare(`SELECT id,state,brief,result,created_at FROM company_tasks
      WHERE tenant_slug=? AND role=? ORDER BY created_at DESC,id DESC LIMIT ?`)
      .bind(tenantSlug, ADS_TASK_ROLE, size).all<AdsApprovalTaskRow>();
    return rows.results;
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

export interface AdsManagerRun {
  analysis: AdsAnalysis;
  copy: AdCopyDraft | null;
  approval_tasks: Array<{ recommendation_id: string; ok: boolean; id: string | null; detail: string }>;
}

/** Analysis, optional copy, and (only when asked) the approval rows for changes. */
export async function runAdsManager(
  env: AdsEnv, tenantSlug: string, input: AdsManagerInput = {}, now: Date = new Date(),
): Promise<AdsManagerRun> {
  const analysis = analyzeAds(tenantSlug, input, now);
  const copy = input.copy_brief ? draftAdCopy(input.copy_brief) : null;
  const approval_tasks: AdsManagerRun["approval_tasks"] = [];
  if (input.open_approval_tasks) {
    for (const recommendation of analysis.recommendations) {
      if (recommendation.action === "keep") continue;
      const receipt = await openApprovalTask(env, tenantSlug, recommendation.approval_task);
      approval_tasks.push({ recommendation_id: recommendation.id, ...receipt });
    }
  }
  return { analysis, copy, approval_tasks };
}

// ---------------------------------------------------------------------------
// Owner-facing text: MSA document, Egyptian voice
// ---------------------------------------------------------------------------
export function renderAdsDocument(analysis: AdsAnalysis, approvals: AdsApprovalTaskRow[] = []): string {
  const lines: string[] = [];
  lines.push(`# إدارة الإعلانات — قراءة الحملات (${analysis.as_of})`);
  lines.push("");
  lines.push(`- المنشأة: ${analysis.tenant_slug}`);
  lines.push(`- التاريخ: ${analysis.as_of} (${analysis.timezone})`);
  lines.push(`- العملة: الجنيه المصري (EGP) فقط. أي مبلغ بعملة أخرى يُستبعد ولا يُحوَّل.`);
  lines.push(`- المنصات الموجودة: ${analysis.platforms.join("، ") || NOT_AVAILABLE} — كل حملة تُقرأ وحدها، بدون جمع بين المنصات.`);
  const used = analysis.sources.filter(source => source.status === "used").map(source => source.label);
  const missing = analysis.sources.filter(source => source.status !== "used");
  lines.push(`- المصادر المستخدمة: ${used.join("، ") || "لا يوجد"}`);
  if (missing.length) lines.push(`- غير متاح: ${missing.map(source => `${source.label} (${source.note})`).join("؛ ")}`);
  lines.push("");
  lines.push("## الأرقام");
  lines.push(analysis.roi_note);
  lines.push("");
  if (!analysis.campaigns.length) {
    lines.push("لا توجد حملات مقروءة في الملف.");
  } else {
    lines.push("| الحملة | المنصة | المصروف | الظهور | النقرات | الليدز | المبيعات |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const campaign of analysis.campaigns) {
      lines.push(`| ${campaign.campaign} | ${campaign.platform.label} | ${campaign.spend_display} | ${campaign.counts_display.impressions} | ${campaign.counts_display.clicks} | ${campaign.counts_display.leads} | ${campaign.counts_display.sales} |`);
    }
    lines.push("");
    lines.push("كل نسبة تُحسب على أساسها فقط: CTR = النقرات ÷ الظهور، تكلفة النقرة = المصروف ÷ النقرات، تكلفة الليد = المصروف ÷ الليدز، تكلفة المبيعة = المصروف ÷ المبيعات. الأساس صفر أو غير موجود ⇒ غير متاح.");
    lines.push("");
    for (const campaign of analysis.campaigns) {
      const read = (id: RatioId) => {
        const metric = metricOf(campaign, id);
        return metric ? `${metric.label_ar}: ${metricDisplay(metric)}` : "";
      };
      lines.push(`- **${campaign.campaign}** (${campaign.platform.label}): ${["ctr", "cpc", "cpl", "cps", "sale_rate"].map(id => read(id as RatioId)).filter(Boolean).join(" · ")}`);
    }
  }
  lines.push("");
  lines.push("## CRM (منفصل تمامًا عن المنصة)");
  if (!analysis.campaigns.length) lines.push(`CRM: ${NOT_AVAILABLE}.`);
  else {
    lines.push("| الحملة | ليدز CRM | مبيعات CRM | تكلفة ليد CRM | تكلفة مبيعة CRM |");
    lines.push("|---|---|---|---|---|");
    for (const campaign of analysis.campaigns) {
      lines.push(`| ${campaign.campaign} | ${campaign.crm.leads_display} | ${campaign.crm.sales_display} | ${campaign.crm.cost_per_lead_display} | ${campaign.crm.cost_per_sale_display} |`);
    }
    lines.push("");
    for (const campaign of analysis.campaigns) {
      if (!campaign.crm.available && campaign.attribution.gap_sales === null) continue;
      lines.push(`- ${campaign.campaign}: ${campaign.attribution.note_ar}`);
    }
    lines.push("أرقام CRM لا تُجمع مع أرقام المنصة ولا تُوسط معها. تكلفة CRM تستخدم المصروف الفعلي والنتيجة المسجلة في CRM فقط.");
  }
  lines.push("");
  lines.push("## الترتيب");
  const rankSection = (title: string, rows: RankedCampaign[]) => {
    lines.push(`### ${title}`);
    if (!rows.length) { lines.push("- لا يوجد."); return; }
    for (const row of rows) lines.push(`- ${row.campaign} (${row.platform})${row.provisional ? " — مؤقت" : ""}: ${row.reason_ar}`);
  };
  rankSection("الفائزون (مبيعات المنصة، الأقل تكلفة أولًا)", analysis.rankings.winners);
  rankSection("الأفضل حسب CRM (الأقل تكلفة أولًا)", analysis.rankings.crm_best);
  rankSection("مصروف بلا نتيجة أو بلا مبيعات منسوبة", analysis.rankings.waste);
  rankSection("مصروف بدون قياس كامل (ليس هدرًا مؤكدًا)", analysis.rankings.unmeasured);
  for (const note of analysis.rankings.notes) lines.push(`- ${note}`);
  lines.push("");
  lines.push("## التوصيات (كل تغيير له طلب موافقة، ولا تنفيذ تلقائي)");
  if (!analysis.recommendations.length) lines.push("لا توجد تغييرات مقترحة الآن.");
  analysis.recommendations.forEach((recommendation, index) => {
    lines.push(`### ${index + 1}. ${recommendation.title_ar}`);
    lines.push(`- لماذا: ${recommendation.why_ar}`);
    lines.push(`- المصروف: ${recommendation.spend_now_display} → ${recommendation.spend_after_display} (الصافي: ${recommendation.delta_display})`);
    lines.push(`- الأثر المتوقع: ${recommendation.impact_ar}`);
    lines.push(`- راقب: ${recommendation.watch_ar}`);
    lines.push(`- طلب الموافقة: role \`${ADS_TASK_ROLE}\` · الحالة \`review\` · التنفيذ من Ads Manager بعد الموافقة.`);
  });
  lines.push("");
  lines.push("## طلبات الموافقة الإعلانية المسجلة");
  if (!approvals.length) lines.push("- لا توجد طلبات موافقة إعلانية مسجلة لهذه المنشأة.");
  for (const approval of approvals) lines.push(`- ${approval.id} · ${approval.state} · ${approval.brief}`);
  lines.push("");
  lines.push("## افتراضات وحدود");
  lines.push("- الفترة هي فترة التصدير نفسها؛ الملف لا يحدد تواريخها، والأرقام لا تُحوَّل إلى «شهري».");
  lines.push("- لا ربط API لحساب الإعلانات: لا قراءة حية ولا تغيير ميزانية أو إيقاف من ميزان.");
  lines.push("- أرقام المنصة وأرقام CRM تختلف بطبيعتها؛ الفرق معلوم ومذكور، وليس خطأً يُصلح برقم موحّد.");
  for (const note of analysis.notes) lines.push(`- ${note}`);
  return lines.join("\n");
}

export function renderAdsSpeech(analysis: AdsAnalysis): string {
  if (!analysis.campaigns.length) return "مفيش ملف إعلانات قابل للقراءة عندي. ارفع CSV من إدارة إعلانات Meta أو TikTok فيه اسم الحملة والمصروف، وأنا أقراه.";
  const campaignCount = (count: number) => count === 1 ? "حملة واحدة" : count === 2 ? "حملتين" : `${count} حملات`;
  const totalSpend = analysis.campaigns.reduce((sum, campaign) => sum + campaign.spend_egp, 0);
  const best = analysis.rankings.winners[0] ?? null;
  const noSales = analysis.campaigns.filter(campaign => campaign.flags.some(flag => flag.id === "no_attributed_sales"));
  const untracked = analysis.campaigns.filter(campaign => campaign.flags.some(flag => flag.id === "no_conversion_tracking" || flag.id === "unmeasured_sales"));
  return [
    `عندك ${campaignCount(analysis.campaigns.length)} في الملف، بإجمالي مصروف ${formatEgp(totalSpend)} — ده مصروف بس، مش عائد.`,
    best ? `أحسن واحدة بالمبيعات: ${best.campaign} على ${best.platform}، تكلفة المبيعة ${best.value_display}.` : "مفيش حملة بمبيعات مسجلة، فمش هسمي فائز من النقرات.",
    noSales.length ? `${campaignCount(noSales.length)} عليها مصروف ومفيش مبيعات منسوبة: دي مش ٠ ROI، دي مبيعات مش متسجلة أو مش متوسمة.` : "",
    untracked.length ? `${campaignCount(untracked.length)} عليها مصروف من غير قياس كامل؛ صلّح التتبع الأول.` : "",
    analysis.recommendations.length ? "في توصيات جاهزة، وأي تغيير ميزانية محتاج موافقتك الأول." : "",
  ].filter(Boolean).join(" ");
}

export function renderCopyDocument(tenantSlug: string, asOf: string, copy: AdCopyDraft): string {
  const lines = [`# مسودات نصوص إعلانية (${asOf})`, "", `- المنشأة: ${tenantSlug}`, `- التاريخ: ${asOf} (${TIME_ZONE})`, ""];
  if (!copy.variants.length) {
    lines.push(copy.notes.join("\n"));
    return lines.join("\n");
  }
  for (const variant of copy.variants) {
    lines.push(`## النسخة ${variant.id} — تختبر: ${variant.tests_ar}`);
    lines.push(`- العنوان: ${variant.headline}`);
    lines.push(`- النص: ${variant.body}`);
    lines.push(`- الدعوة: ${variant.cta}`);
    lines.push(`- كلمات النص: ${variant.word_count}`);
    if (variant.placeholders.length) lines.push(`- حقول ناقصة: ${variant.placeholders.join("، ")}`);
    lines.push("");
  }
  if (copy.creative) {
    lines.push("## بريّف التصميم (نصي)");
    lines.push(`- الرسالة: ${copy.creative.message}`);
    lines.push(`- المقاسات: ${copy.creative.formats.join("، ")}`);
    lines.push(`- الصورة: ${copy.creative.visual}`);
    lines.push(`- النص على الصورة: ${copy.creative.on_art.join(" · ")}`);
    lines.push(`- تجنّب: ${copy.creative.avoid.join("، ")}`);
    lines.push(`- العلامة: ${copy.creative.brand ?? NOT_AVAILABLE}`);
    lines.push("");
  }
  lines.push("## ملاحظات");
  for (const note of copy.notes) lines.push(`- ${note}`);
  return lines.join("\n");
}

/**
 * The business-skills entry point. A campaign CSV gets the campaign report and
 * the tenant's existing ad approval tasks; anything else is read as a copy
 * brief. It performs no write.
 */
export async function runAdsManagerReport(db: AdsDb, tenantSlug: string, brief: string, now: Date): Promise<string> {
  assertTenant(tenantSlug);
  const text = String(brief ?? "").trim();
  if (!text) {
    return "ارفع CSV من إدارة إعلانات Meta أو TikTok (فيه اسم الحملة والمصروف والظهور والنقرات والليدز والمبيعات)، أو اطلب كتابة إعلان: «المنتج: …»، «العرض: …»، «السعر: …».";
  }
  if (looksLikeCampaignCsv(text)) {
    const analysis = analyzeAds(tenantSlug, { csv: text }, now);
    const approvals = await listApprovalTasks({ DB: db }, tenantSlug);
    return renderAdsDocument(analysis, approvals);
  }
  const copy = draftAdCopy(parseCopyBrief(text));
  return renderCopyDocument(tenantSlug, cairoToday(now), copy);
}
