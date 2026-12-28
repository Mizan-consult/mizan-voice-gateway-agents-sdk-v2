// ============================================================================
// VAT-ETA working paper - VAT working, missing documents, ETA readiness
// ============================================================================
// Destination: src/lib/skills/vat-eta.ts
//
// What it does, from the tenant's sales and purchase ledger (business-core or
// a CSV/JSON export the owner pastes) and nothing else:
//   1. summarizes sales and purchases, VAT grouped by rate ONLY where the
//      data states a rate (a row without one is "غير متاح", never assumed);
//   2. works output VAT, input VAT and the net from the amounts present,
//      labelling a total that is partial instead of filling the gap;
//   3. lists the documents that lack a field the ETA e-invoice requires;
//   4. scores readiness for ETA e-invoicing (registration, branch, activity
//      code, e-seal, item coding, ...) with "unverified" where the data does
//      not say;
//   5. writes the questions for the accountant and the deadline calendar.
//
// It NEVER files or submits anything to the Egyptian Tax Authority. There is
// no submission code path: the saved record is a `business_documents` index
// row (`kind='report'`) plus one `company_tasks` row in state `review` that
// holds the paper for the owner and accountant. The task is a review request;
// approving it is not a filing, and no code here marks it approved or sends
// anything on.
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug, taken from the
//     caller's session, never from the payload or the model;
//   - no rate, exemption, threshold or deadline is invented. 14% is the
//     standard rate under Law 67/2016 art. 3, but this module has no rate
//     constant: the rate comes from the data, and the rate and exemptions
//     belong to the accountant;
//   - a missing amount is null and renders "غير متاح"; it is never 0 and it
//     never enters a total as if it were known;
//   - money is EGP with the ISO code, dates are Africa/Cairo, the working
//     paper is MSA, the spoken summary is Egyptian Arabic;
//   - reverse-charge, exemptions and ETA field requirements are cited to the
//     ETA's own publications in sources.md, not guessed.
//
// It has no runtime imports on purpose: it runs unchanged in the Worker, in
// `node --test`, and in the skill's own test.

export const VAT_ETA_SKILL_ID = "vat-eta";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const WORKING_PAPER_STATUS = "prepared_for_review";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const RECORD_ID = /^[a-zA-Z0-9_-]{1,96}$/u;
const DOCUMENT_MAX = 8000;
const LIST_CAP = 30;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface VatEtaStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface VatEtaDb {
  prepare(sql: string): VatEtaStatement;
}
export interface VatEtaEnv {
  DB: VatEtaDb;
}

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new VatEtaInputError("invalid_tenant_slug");
}

export class VatEtaInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VatEtaInputError";
  }
}

// ---------------------------------------------------------------------------
// Text, digits, money
// ---------------------------------------------------------------------------
const NON_ASCII_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/gu;

/** Arabic-Indic and extended Arabic-Indic digits, plus decimal/thousands separators, to ASCII. */
export function normalizeDigitsText(value: string): string {
  return String(value ?? "").replace(NON_ASCII_DIGITS, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  }).replace(/\u066B/gu, ".").replace(/\u066C/gu, ",");
}

const toMinor = (egp: number): number => Math.round(egp * 100);
const fromMinor = (minor: number): number => minor / 100;
const MONEY_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** An amount that does not exist is never printed as zero. */
export function formatEgp(amount: number | null | undefined): string {
  return typeof amount === "number" && Number.isFinite(amount)
    ? CURRENCY + " " + MONEY_FORMAT.format(amount)
    : NOT_AVAILABLE;
}

export function formatRate(rate: number | null | undefined): string {
  return typeof rate === "number" && Number.isFinite(rate) ? Number(rate.toFixed(2)) + "%" : NOT_AVAILABLE;
}

/** "1,234.50", "١٢٣٤٫٥" or "EGP 1234.5" to a number; anything else is null. */
export function parseAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  let text = normalizeDigitsText(value).trim();
  if (!text) return null;
  text = text.replace(/(?:EGP|L\.E\.|LE|ج\.م|جنيه(?:\s+مصري)?)/giu, "");
  text = text.replace(/[\s,\u066C\u00A0]/gu, "");
  if (!/^-?\d+(?:\.\d+)?$/u.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A rate is read exactly as written ("14", "14%"). It is never rounded to a known rate. */
export function parseRate(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 && value <= 999 ? value : null;
  if (typeof value !== "string") return null;
  const text = normalizeDigitsText(value).trim().replace(/\s*%\s*$/u, "");
  const amount = parseAmount(text);
  return amount !== null && amount >= 0 && amount <= 999 ? amount : null;
}

const textOrNull = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, 200) : null;
};

// ---------------------------------------------------------------------------
// Dates (all calendar work on the Cairo wall clock)
// ---------------------------------------------------------------------------
const CAIRO_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
});

/** YYYY-MM-DD on the Cairo calendar (Africa/Cairo), whatever the host zone. */
export function cairoDate(now: Date): string {
  const parts = CAIRO_DATE.formatToParts(now);
  const part = (type: string): string => parts.find(entry => entry.type === type)?.value ?? "";
  return part("year") + "-" + part("month") + "-" + part("day");
}

function buildIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const at = new Date(Date.UTC(year, month - 1, day));
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return null;
  return String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
}

/** YYYY-MM-DD, or DD/MM/YYYY as Egyptians write it. Anything else is null. */
export function parseIsoDate(value: unknown): string | null {
  const text = normalizeDigitsText(String(value ?? "")).trim();
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/u.exec(text);
  if (match) return buildIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(text);
  if (match) return buildIsoDate(Number(match[3]), Number(match[2]), Number(match[1]));
  return null;
}

/** Last day of the month after the one `iso` falls in (the VAT return window). */
export function endOfFollowingMonth(iso: string): string {
  const [year, month] = iso.split("-").map(Number);
  const at = new Date(Date.UTC(year, month + 1, 0));
  return at.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------
function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; }
      else if (ch === '"') quoted = false;
      else current += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) { cells.push(current); current = ""; }
    else current += ch;
  }
  cells.push(current);
  return cells;
}

/** Header row plus data rows, comma / semicolon / tab. Empty text is no rows. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const lines = String(text ?? "").split(/\r?\n/u).filter(line => line.trim().length > 0);
  if (lines.length < 2) return [];
  const headerLine = lines[0];
  const delimiter = headerLine.includes("\t") ? "\t" : headerLine.includes(";") ? ";" : ",";
  const header = splitCsvLine(headerLine, delimiter).map(cell => cell.trim());
  return lines.slice(1).map(line => {
    const cells = splitCsvLine(line, delimiter);
    const row: Record<string, string> = {};
    header.forEach((name, index) => { if (name) row[name] = (cells[index] ?? "").trim(); });
    return row;
  });
}

// ---------------------------------------------------------------------------
// Ledger records
// ---------------------------------------------------------------------------
export type LedgerKind = "sale" | "purchase";

export interface LedgerEntry {
  kind: LedgerKind;
  /** Source line (1-based, header is line 1 for CSV). */
  line: number;
  date: string | null;
  invoice: string | null;
  party: string | null;
  description: string | null;
  /** EGP. null means the data did not give it; it is never 0. */
  net: number | null;
  vat: number | null;
  /** Percent, exactly as present in the data. null means absent. */
  rate: number | null;
  total: number | null;
  buyerType: "B" | "P" | null;
  buyerId: string | null;
  sellerId: string | null;
  itemType: string | null;
  itemCode: string | null;
  unitType: string | null;
  quantity: number | null;
  unitPrice: number | null;
  note: string | null;
}

const FIELD_ALIASES: Record<string, string[]> = {
  date: ["date", "issue_date", "invoice_date", "التاريخ", "تاريخ الإصدار", "تاريخ الاصدار"],
  invoice: ["invoice", "invoice_number", "invoice_no", "number", "document_number", "رقم الفاتورة", "الفاتورة", "رقم المستند"],
  party: ["party", "customer", "supplier", "client", "vendor", "الجهة", "العميل", "المورد"],
  description: ["description", "item", "line_description", "الوصف", "البيان", "الصنف"],
  net: ["net", "subtotal", "amount", "net_amount", "الصافي", "القيمة", "المبلغ"],
  vat: ["vat", "tax", "vat_amount", "tax_amount", "الضريبة", "قيمة الضريبة"],
  rate: ["rate", "vat_rate", "tax_rate", "النسبة", "نسبة الضريبة"],
  total: ["total", "gross", "grand_total", "الإجمالي", "الاجمالي", "إجمالي الفاتورة"],
  buyerType: ["buyer_type", "customer_type", "receiver_type", "نوع المشتري", "نوع العميل"],
  buyerId: ["buyer_id", "buyer_registration", "customer_registration", "customer_tax_id", "الرقم الضريبي للمشتري", "رقم تسجيل المشتري"],
  sellerId: ["seller_id", "seller_registration", "supplier_registration", "supplier_tax_id", "الرقم الضريبي للبائع", "رقم تسجيل البائع"],
  itemType: ["item_type", "code_type", "coding_schema", "نوع الكود"],
  itemCode: ["item_code", "product_code", "gs1", "egs", "كود الصنف", "كود المنتج"],
  unitType: ["unit_type", "unit", "uom", "الوحدة", "وحدة القياس"],
  quantity: ["quantity", "qty", "الكمية"],
  unitPrice: ["unit_price", "price", "سعر الوحدة", "السعر"],
  note: ["note", "notes", "ملاحظات", "ملاحظة"],
};

const normalizeKey = (key: string): string => key.trim().toLowerCase().replace(/[\s_-]+/gu, "");
const ALIAS_INDEX: Map<string, string> = new Map(
  Object.entries(FIELD_ALIASES).flatMap(([field, aliases]) => aliases.map(alias => [normalizeKey(alias), field] as [string, string])),
);

function pickField(row: Record<string, unknown>, field: string): unknown {
  for (const [key, value] of Object.entries(row)) {
    if (ALIAS_INDEX.get(normalizeKey(key)) === field && value !== null && value !== undefined && String(value).trim() !== "") return value;
  }
  return undefined;
}

export function normalizeLedgerEntry(kind: LedgerKind, raw: Record<string, unknown>, line: number): LedgerEntry {
  const get = (field: string): unknown => pickField(raw, field);
  const buyerTypeText = normalizeDigitsText(String(get("buyerType") ?? "")).trim().toUpperCase();
  const buyerType: "B" | "P" | null =
    ["B", "BUSINESS", "COMPANY", "شركة", "منشأة"].includes(buyerTypeText) ? "B"
      : ["P", "PERSON", "INDIVIDUAL", "فرد", "شخص"].includes(buyerTypeText) ? "P"
        : null;
  return {
    kind, line,
    date: parseIsoDate(get("date")),
    invoice: textOrNull(get("invoice")),
    party: textOrNull(get("party")),
    description: textOrNull(get("description")),
    net: parseAmount(get("net")),
    vat: parseAmount(get("vat")),
    rate: parseRate(get("rate")),
    total: parseAmount(get("total")),
    buyerType,
    buyerId: textOrNull(get("buyerId")),
    sellerId: textOrNull(get("sellerId")),
    itemType: textOrNull(get("itemType")),
    itemCode: textOrNull(get("itemCode")),
    unitType: textOrNull(get("unitType")),
    quantity: parseAmount(get("quantity")),
    unitPrice: parseAmount(get("unitPrice")),
    note: textOrNull(get("note")),
  };
}

function normalizeRows(kind: LedgerKind, rows: Array<Record<string, unknown>> | undefined): LedgerEntry[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row, index) => normalizeLedgerEntry(kind, row ?? {}, index + 2));
}

// ---------------------------------------------------------------------------
// Summaries: VAT grouped by rate only where the data states one
// ---------------------------------------------------------------------------
export interface RateBucket {
  /** null is the "rate not in the data" bucket. */
  rate: number | null;
  label: string;
  /** Sum of the net amounts present, EGP. null when none is present. */
  net: number | null;
  vat: number | null;
  count: number;
  missingNet: number;
  missingVat: number;
}

export interface RateSummary {
  buckets: RateBucket[];
  net: number | null;
  vat: number | null;
  rows: number;
  rowsWithoutRate: number;
  rowsWithoutVat: number;
}

interface BucketAccumulator {
  rate: number | null;
  netMinor: number;
  vatMinor: number;
  hasNet: boolean;
  hasVat: boolean;
  count: number;
  missingNet: number;
  missingVat: number;
}

export function summarizeByRate(entries: LedgerEntry[]): RateSummary {
  const buckets = new Map<string, BucketAccumulator>();
  for (const entry of entries) {
    const key = entry.rate === null ? "na" : entry.rate.toFixed(4);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { rate: entry.rate, netMinor: 0, vatMinor: 0, hasNet: false, hasVat: false, count: 0, missingNet: 0, missingVat: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (entry.net === null) bucket.missingNet += 1;
    else { bucket.netMinor += toMinor(entry.net); bucket.hasNet = true; }
    if (entry.vat === null) bucket.missingVat += 1;
    else { bucket.vatMinor += toMinor(entry.vat); bucket.hasVat = true; }
  }
  const sorted = [...buckets.values()].sort((a, b) =>
    a.rate === null ? 1 : b.rate === null ? -1 : b.rate - a.rate);
  let netMinor = 0, vatMinor = 0, hasNet = false, hasVat = false;
  const rows: RateBucket[] = sorted.map(bucket => {
    if (bucket.hasNet) { netMinor += bucket.netMinor; hasNet = true; }
    if (bucket.hasVat) { vatMinor += bucket.vatMinor; hasVat = true; }
    return {
      rate: bucket.rate,
      label: bucket.rate === null ? NOT_AVAILABLE : formatRate(bucket.rate),
      net: bucket.hasNet ? fromMinor(bucket.netMinor) : null,
      vat: bucket.hasVat ? fromMinor(bucket.vatMinor) : null,
      count: bucket.count,
      missingNet: bucket.missingNet,
      missingVat: bucket.missingVat,
    };
  });
  return {
    buckets: rows,
    net: hasNet ? fromMinor(netMinor) : null,
    vat: hasVat ? fromMinor(vatMinor) : null,
    rows: entries.length,
    rowsWithoutRate: entries.filter(entry => entry.rate === null).length,
    rowsWithoutVat: entries.filter(entry => entry.vat === null).length,
  };
}

// ---------------------------------------------------------------------------
// Missing documents (fields the ETA e-invoice needs and the ledger lacks)
// ---------------------------------------------------------------------------
export interface MissingDocument {
  kind: LedgerKind;
  line: number;
  invoice: string | null;
  /** Arabic labels of the ETA-required fields this document lacks. */
  missing: string[];
}

const FIELD_LABELS = {
  date: "تاريخ الإصدار",
  invoice: "رقم الفاتورة",
  sellerId: "رقم تسجيل البائع",
  buyerId: "رقم تسجيل المشتري",
  description: "وصف البند",
  itemType: "نوع كود الصنف (GS1/EGS)",
  itemCode: "كود الصنف",
  unitType: "وحدة القياس",
  quantity: "الكمية",
  unitPrice: "سعر الوحدة",
  net: "الصافي",
  vat: "قيمة الضريبة",
  rate: "نسبة الضريبة",
} as const;

function missingFields(entry: LedgerEntry, taxpayer: TaxpayerProfile | undefined): string[] {
  const missing: string[] = [];
  if (!entry.date) missing.push(FIELD_LABELS.date);
  if (!entry.invoice) missing.push(FIELD_LABELS.invoice);
  if (!(entry.sellerId ?? taxpayer?.registrationNumber)) missing.push(FIELD_LABELS.sellerId);
  if (entry.buyerType === "B" && !entry.buyerId) missing.push(FIELD_LABELS.buyerId);
  if (!entry.description) missing.push(FIELD_LABELS.description);
  if (!entry.itemType) missing.push(FIELD_LABELS.itemType);
  if (!entry.itemCode) missing.push(FIELD_LABELS.itemCode);
  if (!entry.unitType) missing.push(FIELD_LABELS.unitType);
  if (entry.quantity === null) missing.push(FIELD_LABELS.quantity);
  if (entry.unitPrice === null) missing.push(FIELD_LABELS.unitPrice);
  if (entry.net === null) missing.push(FIELD_LABELS.net);
  if (entry.vat === null) missing.push(FIELD_LABELS.vat);
  if (entry.rate === null) missing.push(FIELD_LABELS.rate);
  return missing;
}

// ---------------------------------------------------------------------------
// ETA readiness and the taxpayer profile
// ---------------------------------------------------------------------------
export interface TaxpayerProfile {
  registrationNumber?: string | null;
  branchId?: string | null;
  activityCode?: string | null;
  /** true only when the owner confirms a valid e-seal certificate exists. */
  hasESealCertificate?: boolean | null;
  /** true only when the ERP/invoicing software is registered on the ETA portal. */
  erpRegisteredOnEta?: boolean | null;
}

export type ReadinessState = "ready" | "missing" | "unverified";

export interface ReadinessItem {
  id: string;
  label: string;
  state: ReadinessState;
  detail: string;
}

function readiness(entries: LedgerEntry[], taxpayer: TaxpayerProfile | undefined): ReadinessItem[] {
  const registration = taxpayer?.registrationNumber ?? null;
  const registrationState: ReadinessState = !registration ? "missing"
    : /^\d{9}$/u.test(registration) ? "ready" : "unverified";
  const itemRows = entries.filter(entry => entry.itemCode || entry.itemType);
  const codedRows = entries.filter(entry => entry.itemCode && ["GS1", "EGS"].includes(entry.itemType ?? ""));
  const businessRows = entries.filter(entry => entry.buyerType === "B");
  const booleanState = (value: boolean | null | undefined): ReadinessState =>
    value === true ? "ready" : value === false ? "missing" : "unverified";
  return [
    { id: "seller_registration", label: "رقم التسجيل الضريبي للممول (RIN)", state: registrationState,
      detail: registration ? registrationState === "ready" ? "مسجل في بيانات الممول" : "الرقم موجود لكنه ليس 9 أرقام كما تتطلب المنظومة" : NOT_AVAILABLE },
    { id: "branch_id", label: "كود الفرع", state: taxpayer?.branchId ? "ready" : "missing",
      detail: taxpayer?.branchId ?? NOT_AVAILABLE },
    { id: "activity_code", label: "كود النشاط", state: taxpayer?.activityCode ? "ready" : "missing",
      detail: taxpayer?.activityCode ?? NOT_AVAILABLE },
    { id: "e_seal", label: "شهادة التوقيع/الختم الإلكتروني", state: booleanState(taxpayer?.hasESealCertificate),
      detail: taxpayer?.hasESealCertificate === true ? "مؤكدة من المالك" : taxpayer?.hasESealCertificate === false ? "غير موجودة" : "لم يتم التحقق" },
    { id: "erp_registration", label: "تسجيل نظام الفواتير على بوابة المصلحة", state: booleanState(taxpayer?.erpRegisteredOnEta),
      detail: taxpayer?.erpRegisteredOnEta === true ? "مؤكد" : taxpayer?.erpRegisteredOnEta === false ? "غير مسجل" : "لم يتم التحقق" },
    { id: "item_coding", label: "تكويد الأصناف (GS1/EGS)",
      state: entries.length === 0 ? "unverified" : codedRows.length === entries.length ? "ready" : itemRows.length === entries.length ? "unverified" : "missing",
      detail: entries.length === 0 ? "لا توجد بنود لتقييمها" : codedRows.length + " من " + entries.length + " بند عليه كود GS1/EGS" },
    { id: "buyer_identification", label: "تعريف المشتري في معاملات الشركات",
      state: businessRows.length === 0 ? "unverified" : businessRows.every(entry => entry.buyerId) ? "ready" : "missing",
      detail: businessRows.length === 0 ? "لا توجد معاملات مشتري شركة في الكشف" : businessRows.filter(entry => !entry.buyerId).length + " فاتورة شركة بدون رقم المشتري" },
    { id: "invoice_serial", label: "تسلسل أرقام الفواتير",
      state: entries.length > 0 && entries.every(entry => entry.invoice) ? "ready" : entries.length === 0 ? "unverified" : "missing",
      detail: entries.filter(entry => !entry.invoice).length + " سطر بدون رقم فاتورة" },
    { id: "rate_in_data", label: "نسبة الضريبة مذكورة في البيانات",
      state: entries.length === 0 ? "unverified" : entries.every(entry => entry.rate !== null) ? "ready" : "missing",
      detail: entries.filter(entry => entry.rate === null).length + " سطر من غير نسبة؛ النسبة تتحدد من المحاسب ولا تفترضها الورقة" },
    { id: "submission_path", label: "مسار الإرسال للمصلحة", state: "unverified",
      detail: "الإرسال بيتم من بوابة الفاتورة الإلكترونية بمعرفة الممول أو المحاسب؛ ميزان مابيرسلش أي مستند للمصلحة" },
  ];
}

// ---------------------------------------------------------------------------
// Accountant question sheet
// ---------------------------------------------------------------------------
export interface AccountantQuestion {
  topic: string;
  question: string;
  basis: string;
}

function capped(list: string[], cap = 8): string {
  return list.length <= cap ? list.join("، ") : list.slice(0, cap).join("، ") + " وغيرها " + (list.length - cap);
}

function accountantQuestions(
  entries: LedgerEntry[], sales: RateSummary, purchases: RateSummary,
  exclusions: string[], indexDocuments: BusinessDocumentRow[],
): AccountantQuestion[] {
  const questions: AccountantQuestion[] = [];
  const list = (label: string, value: string | null): string => value ? label + " " + value : label + " " + NOT_AVAILABLE;
  if (sales.rowsWithoutRate + purchases.rowsWithoutRate > 0) {
    const rows = entries.filter(entry => entry.rate === null).map(entry => list("سطر " + entry.line, entry.invoice));
    questions.push({ topic: "نسبة الضريبة", basis: (sales.rowsWithoutRate + purchases.rowsWithoutRate) + " سطر من غير نسبة",
      question: "فيه " + (sales.rowsWithoutRate + purchases.rowsWithoutRate) + " سطر من غير نسبة ضريبة (" + capped(rows) + "). إيه النسبة الصحيحة لكل واحد؟ ما تفترضهاش الورقة." });
  }
  const oddRates = entries.filter(entry => entry.rate !== null && entry.rate > 0 && entry.rate < 1);
  if (oddRates.length) {
    questions.push({ topic: "نسبة الضريبة", basis: "نسبة مكتوبة ككسر", question: "فيه سطور نسبتهم أقل من 1% (" + capped(oddRates.map(entry => list("سطر " + entry.line, entry.invoice))) + "). هل دي نسبة مكتوبة ككسر ولا نسبة فعلية؟" });
  }
  const mismatched = entries.filter(entry =>
    entry.net !== null && entry.vat !== null && entry.rate !== null &&
    Math.abs(toMinor(entry.net) * entry.rate / 100 - toMinor(entry.vat)) > 5);
  if (mismatched.length) {
    questions.push({ topic: "حساب الضريبة", basis: "قيمة الضريبة لا تطابق النسبة × الصافي",
      question: "فيه سطور الضريبة فيها مش مطابقة للنسبة × الصافي (" + capped(mismatched.map(entry => list("سطر " + entry.line, entry.invoice))) + "). أي رقم هو الصحيح؟" });
  }
  const uncoded = entries.filter(entry => !entry.itemCode || !entry.itemType);
  if (uncoded.length) {
    questions.push({ topic: "تكويد الأصناف", basis: uncoded.length + " بند بدون كود GS1/EGS",
      question: "فيه " + uncoded.length + " بند من غير كود صنف GS1/EGS. هل الأكواد موجودة في نظام المبيعات، ومين المسؤول عن إضافتها؟" });
  }
  const unclassified = entries.filter(entry => entry.buyerType === null);
  if (unclassified.length) {
    questions.push({ topic: "تصنيف المشتري", basis: unclassified.length + " فاتورة بدون نوع مشتري",
      question: "فيه " + unclassified.length + " فاتورة مش محدد فيها المشتري شركة ولا فرد (" + capped(unclassified.map(entry => list("سطر " + entry.line, entry.invoice))) + "). شركة ولا فرد؟ النوع بيحدد الإلزام بالرقم الضريبي." });
  }
  const purchasesWithoutNumber = entries.filter(entry => entry.kind === "purchase" && !entry.invoice);
  if (purchasesWithoutNumber.length) {
    questions.push({ topic: "مشتريات", basis: "مشتريات بدون رقم فاتورة",
      question: "فيه " + purchasesWithoutNumber.length + " سطر مشتريات من غير رقم فاتورة. هل فيه فاتورة إلكترونية صالحة للخصم لكل واحد؟" });
  }
  const zeroRated = entries.filter(entry => entry.rate === 0);
  if (zeroRated.length) {
    questions.push({ topic: "نسبة صفرية أو إعفاء", basis: "سطور بنسبة 0%",
      question: "فيه " + zeroRated.length + " سطر بنسبة 0% (" + capped(zeroRated.map(entry => list("سطر " + entry.line, entry.invoice))) + "). ده تصدير بنسبة صفرية ولا إعفاء؟ التصنيف لازم يكون صح قبل الإقرار." });
  }
  const negative = entries.filter(entry => (entry.net ?? 0) < 0 || (entry.vat ?? 0) < 0);
  if (negative.length) {
    questions.push({ topic: "إشعارات دائنة", basis: "مبالغ سالبة",
      question: "فيه " + negative.length + " سطر بمبلغ سالب (" + capped(negative.map(entry => list("سطر " + entry.line, entry.invoice))) + "). هل دي إشعارات دائنة مربوطة بالفاتورة الأصلية؟" });
  }
  if (exclusions.length) {
    questions.push({ topic: "الفترة", basis: "سطور خارج الفترة",
      question: "فيه " + exclusions.length + " سطر تاريخه خارج الفترة (" + capped(exclusions) + "). تتأكد لو تخص فترة تانية؟" });
  }
  const invoiceNumbers = entries.map(entry => entry.invoice).filter((value): value is string => !!value);
  const unindexed = invoiceNumbers.filter(invoice => !indexDocuments.some(doc =>
    (doc.reference ?? "").includes(invoice) || doc.title.includes(invoice)));
  if (unindexed.length) {
    questions.push({ topic: "فهرس المستندات", basis: "فواتير غير مسجلة في فهرس ميزان",
      question: "فيه " + unindexed.length + " فاتورة في الكشف مش مسجلة في فهرس مستندات ميزان (" + capped([...new Set(unindexed)]) + "). هل تتسجل قبل المراجعة؟" });
  }
  const unmatchedIndex = indexDocuments.filter(doc => doc.kind === "invoice_ref" &&
    !invoiceNumbers.some(invoice => (doc.reference ?? "").includes(invoice) || doc.title.includes(invoice)));
  if (unmatchedIndex.length) {
    questions.push({ topic: "فهرس المستندات", basis: "مستندات مسجلة بدون سطر مقابل",
      question: "فيه " + unmatchedIndex.length + " مستند مسجل في ميزان من غير سطر مقابل في الكشف (" + capped(unmatchedIndex.map(doc => doc.title)) + "). هل تخص فترة تانية؟" });
  }
  questions.push({ topic: "الإعفاءات", basis: "قاعدة ثابتة للمراجعة",
    question: "هل فيه بنود معفاة أو خاضعة لضريبة الجدول في الفترة؟ النسبة والإعفاء يتحددان من المحاسب، والورقة مابتفترضهمش." });
  questions.push({ topic: "التكليف العكسي", basis: "قاعدة ثابتة للمراجعة",
    question: "هل فيه خدمات مستوردة من غير مقيم في الفترة تستوجب التكليف العكسي (نموذج 111)؟" });
  questions.push({ topic: "الاعتماد", basis: "قاعدة ثابتة للمراجعة",
    question: "هل شهادة التوقيع/الختم الإلكتروني سارية، ومين المسؤول عن الإرسال من بوابة الفاتورة الإلكترونية؟" });
  return questions;
}

// ---------------------------------------------------------------------------
// Deadline calendar
// ---------------------------------------------------------------------------
export interface DeadlineEntry {
  id: string;
  label: string;
  /** YYYY-MM-DD on the Cairo calendar; null for a continuous process. */
  dueDate: string | null;
  state: string;
  source: string;
}

function deadlines(periodTo: string, today: string): DeadlineEntry[] {
  const returnDue = endOfFollowingMonth(periodTo);
  const state = (due: string): string => due < today ? "فات موعده — راجع المحاسب" : due === today ? "اليوم" : "قادم";
  return [
    { id: "vat_return", label: "تقديم إقرار ضريبة القيمة المضافة (نموذج 10) وسداد المستحق",
      dueDate: returnDue, state: state(returnDue),
      source: "قانون الإجراءات الضريبية الموحد 206/2020 م31؛ إعلان مصلحة الضرائب 2022-02-25" },
    { id: "vat_payment", label: "سداد الضريبة المستحقة مع الإقرار", dueDate: returnDue, state: state(returnDue),
      source: "قانون الإجراءات الضريبية الموحد 206/2020 م31-32" },
    { id: "e_invoice", label: "إرسال الفاتورة الإلكترونية (B2B) يوم الإصدار", dueDate: null, state: "عملية مستمرة",
      source: "إعلان مصلحة الضرائب 2022-09-28 (الإرسال لحظيًا من 2023-01-01)" },
    { id: "e_receipt", label: "إرسال الإيصال الإلكتروني (B2C) خلال 24 ساعة", dueDate: null, state: "عملية مستمرة",
      source: "دليل أسئلة الإيصال الإلكتروني v24 (2024-01-31)" },
  ];
}

// ---------------------------------------------------------------------------
// The working paper
// ---------------------------------------------------------------------------
export interface BusinessDocumentRow {
  id: string;
  kind: string;
  title: string;
  reference: string | null;
  created_at: number;
}

export interface AssembleInput {
  tenantSlug: string;
  period: { from: string; to: string };
  taxpayer?: TaxpayerProfile;
  sales?: Array<Record<string, unknown>>;
  purchases?: Array<Record<string, unknown>>;
  indexDocuments?: BusinessDocumentRow[];
  now: Date;
}

export interface VatWorkingPaper {
  tenantSlug: string;
  period: { from: string; to: string };
  preparedOn: string;
  status: typeof WORKING_PAPER_STATUS;
  /** Always false: this skill has no ETA submission path. */
  etaSubmission: false;
  currency: typeof CURRENCY;
  timeZone: typeof TIME_ZONE;
  taxpayer: { registration: string; branch: string; activity: string };
  sales: RateSummary;
  purchases: RateSummary;
  vat: { output: number | null; input: number | null; net: number | null; outputPartial: boolean; inputPartial: boolean };
  missingDocuments: MissingDocument[];
  readiness: ReadinessItem[];
  questions: AccountantQuestion[];
  deadlines: DeadlineEntry[];
  exclusions: string[];
  rowCounts: { sales: number; purchases: number };
}

export function assembleVatWorkingPaper(input: AssembleInput): VatWorkingPaper {
  assertTenant(input.tenantSlug);
  const from = parseIsoDate(input.period?.from);
  const to = parseIsoDate(input.period?.to);
  if (!from || !to || from > to) throw new VatEtaInputError("invalid_period");
  const today = cairoDate(input.now ?? new Date());
  const allSales = normalizeRows("sale", input.sales);
  const allPurchases = normalizeRows("purchase", input.purchases);
  const exclusions: string[] = [];
  const keep = (entry: LedgerEntry): boolean => {
    if (!entry.date) return true;
    const inside = entry.date >= from && entry.date <= to;
    if (!inside) {
      exclusions.push((entry.invoice ?? "سطر " + entry.line) + " (" + entry.date + ")");
    }
    return inside;
  };
  const sales = allSales.filter(keep);
  const purchases = allPurchases.filter(keep);
  const entries = [...sales, ...purchases];
  const salesSummary = summarizeByRate(sales);
  const purchasesSummary = summarizeByRate(purchases);

  const outputVat = salesSummary.vat;
  const inputVat = purchasesSummary.vat;
  const netVat = outputVat !== null && inputVat !== null ? fromMinor(toMinor(outputVat) - toMinor(inputVat)) : null;

  const missingDocuments: MissingDocument[] = entries
    .map(entry => ({ kind: entry.kind, line: entry.line, invoice: entry.invoice, missing: missingFields(entry, input.taxpayer) }))
    .filter(item => item.missing.length > 0);

  return {
    tenantSlug: input.tenantSlug,
    period: { from, to },
    preparedOn: today,
    status: WORKING_PAPER_STATUS,
    etaSubmission: false,
    currency: CURRENCY,
    timeZone: TIME_ZONE,
    taxpayer: {
      registration: input.taxpayer?.registrationNumber ?? NOT_AVAILABLE,
      branch: input.taxpayer?.branchId ?? NOT_AVAILABLE,
      activity: input.taxpayer?.activityCode ?? NOT_AVAILABLE,
    },
    sales: salesSummary,
    purchases: purchasesSummary,
    vat: {
      output: outputVat, input: inputVat, net: netVat,
      outputPartial: salesSummary.rowsWithoutVat > 0,
      inputPartial: purchasesSummary.rowsWithoutVat > 0,
    },
    missingDocuments,
    readiness: readiness(entries, input.taxpayer),
    questions: accountantQuestions(entries, salesSummary, purchasesSummary, exclusions, input.indexDocuments ?? []),
    deadlines: deadlines(to, today),
    exclusions,
    rowCounts: { sales: allSales.length, purchases: allPurchases.length },
  };
}

// ---------------------------------------------------------------------------
// Rendering (MSA for the document, Egyptian Arabic for speech)
// ---------------------------------------------------------------------------
function rateTable(summary: RateSummary, heading: string): string[] {
  const out = [heading];
  if (!summary.rows) return [...out, "لا توجد سطور في هذه الفترة.", ""];
  out.push("| النسبة | عدد السطور | الصافي (EGP) | الضريبة (EGP) | سطور بلا مبلغ |", "|---|---|---|---|---|");
  for (const bucket of summary.buckets) {
    const gaps = bucket.missingNet + bucket.missingVat;
    out.push("| " + bucket.label + " | " + bucket.count + " | " + formatEgp(bucket.net) + " | " + formatEgp(bucket.vat) + " | " + (gaps ? String(gaps) : "—") + " |");
  }
  out.push("| **الإجمالي** | " + summary.rows + " | " + formatEgp(summary.net) + " | " + formatEgp(summary.vat) + " | " + (summary.rowsWithoutRate ? summary.rowsWithoutRate + " سطر بلا نسبة" : "—") + " |", "");
  return out;
}

export function renderVatWorkingPaper(paper: VatWorkingPaper): string {
  const out: string[] = [];
  out.push("# ورقة عمل ضريبة القيمة المضافة والفاتورة الإلكترونية", "");
  out.push("- المنشأة: " + paper.tenantSlug);
  out.push("- الفترة: من " + paper.period.from + " إلى " + paper.period.to + " (توقيت القاهرة)");
  out.push("- تاريخ الإعداد: " + paper.preparedOn);
  out.push("- العملة: EGP (الجنيه المصري)");
  out.push("- الحالة: معدة للمراجعة مع المحاسب — **لم يتم تقديم أي مستند إلى مصلحة الضرائب المصرية**.", "");

  out.push("## بيانات الممول", "");
  out.push("- رقم التسجيل الضريبي: " + paper.taxpayer.registration);
  out.push("- كود الفرع: " + paper.taxpayer.branch);
  out.push("- كود النشاط: " + paper.taxpayer.activity, "");

  out.push(...rateTable(paper.sales, "## ملخص المبيعات (ضريبة المخرجات)"));
  out.push(...rateTable(paper.purchases, "## ملخص المشتريات (ضريبة المدخلات)"));

  out.push("## حساب الضريبة", "");
  out.push("- ضريبة المخرجات: " + formatEgp(paper.vat.output) + (paper.vat.outputPartial ? " (ناقصة: فيه سطور بلا قيمة ضريبة)" : ""));
  out.push("- ضريبة المدخلات: " + formatEgp(paper.vat.input) + (paper.vat.inputPartial ? " (ناقصة: فيه سطور بلا قيمة ضريبة)" : ""));
  out.push("- صافي الضريبة المستحقة: " + formatEgp(paper.vat.net) + (paper.vat.net === null ? " (يتحسب لما الطرفان يكونا مكتملين)" : "") + ".");
  out.push("- المشتريات المسموح بخصمها والإعفاءات: يحددها المحاسب، والورقة لا تفترضها.", "");

  out.push("## المستندات الناقصة", "");
  if (!paper.missingDocuments.length) out.push("لا يوجد نقص في الحقول المطلوبة للبنود المتاحة.");
  else {
    out.push("الحقول المطلوبة في الفاتورة الإلكترونية حسب دليل المصلحة (ETA SDK, Invoice v1.0) واللائحة التنفيذية لقانون 206/2020 (م42):", "");
    for (const doc of paper.missingDocuments.slice(0, LIST_CAP)) {
      out.push("- " + (doc.kind === "sale" ? "فاتورة بيع" : "فاتورة مشتريات") + " " + (doc.invoice ?? "سطر " + doc.line) + ": ناقص — " + doc.missing.join("، "));
    }
    if (paper.missingDocuments.length > LIST_CAP) out.push("- وغيرها " + (paper.missingDocuments.length - LIST_CAP) + " مستندًا.");
  }
  out.push("");

  out.push("## تدقيق جاهزية الفاتورة الإلكترونية", "");
  const stateLabel: Record<ReadinessState, string> = { ready: "جاهز", missing: "ناقص", unverified: "لم يتم التحقق" };
  for (const item of paper.readiness) out.push("- [" + stateLabel[item.state] + "] " + item.label + ": " + item.detail);
  out.push("");

  out.push("## أسئلة للمحاسب", "");
  paper.questions.forEach((question, index) => out.push((index + 1) + ". (" + question.topic + ") " + question.question));
  out.push("");

  out.push("## تقويم المواعيد", "");
  out.push("| الموعد | التاريخ | الحالة | المصدر |", "|---|---|---|---|");
  for (const entry of paper.deadlines) out.push("| " + entry.label + " | " + (entry.dueDate ?? "مستمر") + " | " + entry.state + " | " + entry.source + " |");
  out.push("", "التاريخ المعتمد للإقرار يراجعه المحاسب؛ المصلحة تعلن أن مهلة الإقرار الشهري هي الشهر التالي لنهاية الفترة الضريبية.");
  out.push("");

  if (paper.exclusions.length) {
    out.push("## سطور خارج الفترة (لم تدخل الملخص)", "");
    for (const exclusion of paper.exclusions.slice(0, LIST_CAP)) out.push("- " + exclusion);
    if (paper.exclusions.length > LIST_CAP) out.push("- وغيرها " + (paper.exclusions.length - LIST_CAP));
    out.push("");
  }

  out.push("## حدود هذه الورقة", "");
  out.push("- هذه ورقة عمل للمراجعة، وليست إقرارًا ضريبيًا ولا استشارة ضريبية.");
  out.push("- البيانات من كشف المالك أو نظامه المحاسبي، ولم يتم التحقق منها من بوابة المصلحة.");
  out.push("- ميزان لا يرسل الفواتير ولا يقدم الإقرارات للمصلحة، ولا يعتمد شيئًا نيابة عن المحاسب.");
  return out.join("\n");
}

export function vatEtaSummaryEgyptianAr(paper: VatWorkingPaper): string {
  const partial = paper.vat.outputPartial || paper.vat.inputPartial ? " فيه مبالغ ضريبة ناقصة في الكشف، فالإجمالي مؤقت." : "";
  return "ورقة الضريبة جاهزة للمراجعة: مبيعات " + formatEgp(paper.sales.net) +
    " وضريبة مخرجات " + formatEgp(paper.vat.output) + "، مشتريات " + formatEgp(paper.purchases.net) +
    " وضريبة مدخلات " + formatEgp(paper.vat.input) + "، والصافي " + formatEgp(paper.vat.net) + "." + partial +
    " فيه " + paper.missingDocuments.length + " مستند ناقص و" + paper.questions.length + " سؤال للمحاسب. مافيش أي حاجة اترسلت للمصلحة.";
}

// ---------------------------------------------------------------------------
// Persistence: document index + a review task. No submission.
// ---------------------------------------------------------------------------
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Same derivation as business-core's internal derivedId: the tenant is in the hash. */
async function derivedId(prefix: string, domain: string, tenantSlug: string, key: string): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([domain, tenantSlug, key]));
  return prefix + digest.slice(0, 40);
}

/** Tenant-scoped read of the document index (business-core `business_documents`). */
export async function readBusinessDocuments(env: VatEtaEnv, tenantSlug: string, limit = 100): Promise<BusinessDocumentRow[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return [];
  const capped = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  try {
    const rows = await env.DB.prepare(
      "SELECT id,kind,title,reference,created_at FROM business_documents WHERE tenant_slug=? ORDER BY created_at DESC,id LIMIT ?",
    ).bind(tenantSlug, capped).all<BusinessDocumentRow>();
    return rows.results;
  } catch {
    // Migration 025 may not be applied: the index is then simply unavailable.
    return [];
  }
}

export interface SaveVatInput extends Omit<AssembleInput, "tenantSlug" | "indexDocuments" | "now"> {
  now?: Date;
  idempotencyKey?: string;
}

export interface SavedVatPaper {
  ok: boolean;
  detail: string;
  status: "prepared_for_review" | "not_saved";
  /** Always false. There is no ETA submission in this skill. */
  etaSubmission: false;
  documentId?: string;
  reference?: string;
  /** The review task for the owner and accountant; null when it was not queued. */
  reviewTaskId?: string | null;
  verified?: boolean;
  paper?: VatWorkingPaper;
}

export async function saveVatWorkingPaper(env: VatEtaEnv, tenantSlug: string, input: SaveVatInput): Promise<SavedVatPaper> {
  const fail = (detail: string): SavedVatPaper => ({ ok: false, detail, status: "not_saved", etaSubmission: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  const now = input.now ?? new Date();
  let paper: VatWorkingPaper;
  try {
    const indexDocuments = await readBusinessDocuments(env, tenantSlug, 200);
    paper = assembleVatWorkingPaper({ ...input, tenantSlug, indexDocuments, now });
  } catch (error) {
    return fail(error instanceof VatEtaInputError ? error.message : "vat_paper_failed");
  }
  const text = renderVatWorkingPaper(paper);
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug, period: paper.period,
    sales: input.sales ?? [], purchases: input.purchases ?? [], taxpayer: input.taxpayer ?? {},
  }));
  const idempotencyKey = input.idempotencyKey ?? "vat-eta:" + fingerprint;
  const documentId = await derivedId("doc-", "vat-eta-paper-v1", tenantSlug, idempotencyKey);
  const reference = ("vat:" + paper.period.from + ".." + paper.period.to + ";paper:" + documentId).slice(0, 256);
  const title = ("ورقة عمل ضريبة القيمة المضافة " + paper.period.from + " إلى " + paper.period.to).slice(0, 200);
  try {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)",
    ).bind(documentId, tenantSlug, "report", title, reference).run();
  } catch {
    return fail("document_store_unavailable");
  }
  // Success is proven by a tenant-scoped re-read, not by the insert's return.
  const saved = await env.DB.prepare(
    "SELECT id,kind,title FROM business_documents WHERE id=? AND tenant_slug=?",
  ).bind(documentId, tenantSlug).first<{ id: string; kind: string; title: string }>();
  if (!saved) return fail("document_not_verified");

  // A review row for the owner and the accountant. It is not a filing, and
  // this module has no path that approves it, marks it sent, or talks to ETA.
  const reviewTaskId = "owner-" + await sha256Hex(JSON.stringify(["vat-eta-review-v1", tenantSlug, documentId]));
  const brief = ("مراجعة ورقة عمل ضريبة القيمة المضافة " + paper.period.from + " إلى " + paper.period.to +
    " مع المحاسب. لا يوجد تقديم للمصلحة من ميزان.").slice(0, 1000);
  const result = text.length > DOCUMENT_MAX
    ? text.slice(0, DOCUMENT_MAX - 80) + "\n… (النص الكامل في المستند " + documentId + ")"
    : text;
  let queued: string | null = null;
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(reviewTaskId, tenantSlug, VAT_ETA_SKILL_ID, brief, result, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(reviewTaskId, tenantSlug).first<{ state: string }>();
    if (task?.state === "review") queued = reviewTaskId;
  } catch {
    queued = null;
  }

  return {
    ok: true,
    detail: queued
      ? "Working paper recorded; review task queued for the owner and accountant. Nothing was submitted to ETA."
      : "Working paper recorded; the review task could not be queued. Nothing was submitted to ETA.",
    status: "prepared_for_review",
    etaSubmission: false,
    documentId,
    reference,
    reviewTaskId: queued,
    verified: true,
    paper,
  };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const vatEtaLabel: readonly [string, string] = [
  "ورقة عمل الضريبة والفاتورة الإلكترونية",
  "تجهز ورقة عمل لضريبة القيمة المضافة من كشف المبيعات والمشتريات: ملخص لكل نسبة موجودة في البيانات، المستندات الناقصة، قائمة تدقيق جاهزية الفاتورة الإلكترونية، أسئلة للمحاسب، وتقويم المواعيد. لا ترسل ولا تقدم أي شيء للمصلحة.",
];

function rowsFrom(value: unknown): Array<Record<string, unknown>> {
  if (typeof value === "string") return parseCsv(value).map(row => ({ ...row }));
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row));
}

/**
 * `brief` is the JSON the owner chat prepares:
 * `{ period: {from, to}, taxpayer?, sales?, purchases?, salesCsv?, purchasesCsv?, idempotencyKey? }`.
 * Anything else is answered with what is missing, never with invented figures.
 */
export async function runVatEta(env: VatEtaEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(brief);
    payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    payload = null;
  }
  if (!payload) {
    return "محتاج كشف الفترة في صيغة منظمة: {\"period\":{\"from\":\"YYYY-MM-DD\",\"to\":\"YYYY-MM-DD\"},\"sales\":[...],\"purchases\":[...]} — الصفوف ممكن تكون JSON أو CSV. ابعتها وأنا أجهز الورقة للمحاسب.";
  }
  const period = payload.period as { from?: unknown; to?: unknown } | undefined;
  const saved = await saveVatWorkingPaper(env, tenantSlug, {
    period: { from: String(period?.from ?? ""), to: String(period?.to ?? "") },
    taxpayer: payload.taxpayer as TaxpayerProfile | undefined,
    sales: rowsFrom(payload.sales ?? payload.salesCsv),
    purchases: rowsFrom(payload.purchases ?? payload.purchasesCsv),
    idempotencyKey: typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : undefined,
    now,
  });
  if (!saved.ok || !saved.paper) return "مقدرتش أجهز الورقة: " + saved.detail;
  return [
    vatEtaSummaryEgyptianAr(saved.paper),
    "المستند: " + saved.documentId + " · " + (saved.reviewTaskId ? "مهمة مراجعة: " + saved.reviewTaskId : "مهمة المراجعة محتاجة متابعة."),
    "راجع الورقة أنت والمحاسب. مافيش إرسال ولا تقديم للمصلحة من ميزان.",
  ].join("\n");
}
