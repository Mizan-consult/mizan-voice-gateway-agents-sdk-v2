// ============================================================================
// Pay the bills - approved supplier bills to a cash-checked payment run
// ============================================================================
// Destination: src/lib/skills/pay-the-bills.ts
//
// What it does, from approved bills (the ap-processor memo rows or a CSV) and
// a cash position, and nothing else:
//   1. reads each approved bill (vendor, invoice number, due date, total) and
//      holds what cannot be paid: a missing or unreadable total, a currency
//      that is not EGP, a missing vendor or invoice number;
//   2. dedupes by vendor + invoice number inside the batch and against bills
//      already paid, so one bill can never be paid twice;
//   3. checks the run against the cash position BEFORE proposing anything:
//      an unknown balance refuses the proposal (it is never assumed
//      sufficient), a tight balance proposes it qualified, a shortfall
//      refuses it and names the gap;
//   4. builds the run: per-bill EGP amounts, vendor, due date, grouped by
//      vendor, with the total leaving the account;
//   5. stages TWO separate approval tasks in `company_tasks` state `review`:
//      the run approval and the execution approval. Approving the run is not
//      approving its execution, and neither one moves money: this skill has
//      no bank call, no payment function and no ledger write. The owner pays
//      from the business bank account or InstaPay, and records the payment.
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug, taken from the
//     caller's session, never from the payload or the model;
//   - no amount or balance is invented. A missing or unreadable figure is
//     null and renders "غير متاح"; it is never zero, and it never enters a
//     total as if it were known;
//   - an unknown cash balance is never treated as enough. An explicit zero
//     balance is a real zero;
//   - a duplicate is never paid twice;
//   - money is EGP with the ISO code, dates are Africa/Cairo, the run sheet is
//     MSA, the spoken summary is Egyptian Arabic;
//   - a foreign currency is not converted at an invented rate; the bill waits
//     for the accountant's rate.
//
// It has no runtime imports on purpose: it runs unchanged in the Worker, in
// `node --test`, and in the skill's own test.

export const PAY_BILLS_SKILL_ID = "pay-the-bills";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const RUN_STATUS = "staged_for_review";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
/** The coding gate this run builds on. Its task has to be approved first. */
export const BILLS_APPROVAL_ROLE = "ap-processor";
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/u;
const LIST_CAP = 30;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface PayBillsStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface PayBillsDb {
  prepare(sql: string): PayBillsStatement;
}
export interface PayBillsEnv {
  DB: PayBillsDb;
}

export class PayBillsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayBillsInputError";
  }
}

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new PayBillsInputError("invalid_tenant_slug");
}

// ---------------------------------------------------------------------------
// Text, digits, money (the same reading rules as the AP memo)
// ---------------------------------------------------------------------------
const NON_ASCII_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/gu;

/** Arabic-Indic and extended Arabic-Indic digits to ASCII. */
export function normalizeDigitsText(value: string): string {
  return String(value ?? "").replace(NON_ASCII_DIGITS, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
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

/** A number that could be a truncated or smudged read is never completed. */
export function parseMoneyText(input: string): number | null {
  let text = normalizeDigitsText(String(input ?? "")).trim();
  if (!text) return null;
  let negative = false;
  if (/^\(.*\)$/u.test(text)) { negative = true; text = text.slice(1, -1); }
  text = text.replace(/(?:EGP|L\.E\.?|LE|ج\.م|جنيه(?:\s+مصري)?)/giu, " ");
  text = text.replace(/[\s\u00A0\u202F]/gu, "");
  text = text.replace(/\u066C/gu, ",").replace(/\u066B/gu, ".");
  if (text.startsWith("+")) text = text.slice(1);
  if (text.startsWith("-")) { negative = true; text = text.slice(1); }
  if (text.endsWith("-")) { negative = true; text = text.slice(0, -1); }
  if (!/^\d[\d.,]*$/u.test(text)) return null;
  const lastComma = text.lastIndexOf(",");
  const lastDot = text.lastIndexOf(".");
  let normalized: string;
  if (lastComma >= 0 && lastDot >= 0) {
    const decimal = lastComma > lastDot ? "," : ".";
    const grouping = decimal === "," ? "." : ",";
    const [integerRaw, ...fractionParts] = text.split(decimal);
    const integerPart = integerRaw.split(grouping).join("");
    const fractionPart = fractionParts.join("");
    if (!/^\d+$/u.test(integerPart) || !/^\d+$/u.test(fractionPart)) return null;
    normalized = integerPart + "." + fractionPart;
  } else if (lastComma >= 0) {
    // A comma is a thousands separator, or the number is malformed. It is
    // never read as a decimal point: "1,84" must not become 1.84.
    const parts = text.split(",");
    if (parts.length < 2 || !parts.every(part => /^\d+$/u.test(part)) || parts.slice(1).some(part => part.length !== 3)) return null;
    normalized = parts.join("");
  } else if (lastDot >= 0) {
    const parts = text.split(".");
    if (parts.length > 2 || !parts.every(part => /^\d+$/u.test(part))) return null;
    // "1.140": thousands grouping or a decimal? Never guess.
    if (parts[1].length === 3 && parts[0].length <= 3) return null;
    normalized = text;
  } else {
    normalized = text;
  }
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return negative ? -parsed : parsed;
}

// ---------------------------------------------------------------------------
// Dates (read on the Cairo wall clock, written YYYY-MM-DD)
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

/** YYYY-MM-DD, or DD/MM/YYYY as Egyptians write it (and DD-MM-YYYY). */
export function parseDateText(value: unknown): string | null {
  const text = normalizeDigitsText(String(value ?? "")).trim();
  let match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/u.exec(text);
  if (match) return buildIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/u.exec(text);
  if (match) return buildIsoDate(Number(match[3]), Number(match[2]), Number(match[1]));
  return null;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// CSV (comma, semicolon or tab; quoted cells; BOM tolerated)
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

export function parseCsv(text: string): Array<Record<string, string>> {
  const lines = String(text ?? "").replace(/^\uFEFF/u, "").split(/\r?\n/u).filter(line => line.trim().length > 0);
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
// The bills: from ap-processor staging rows or a CSV export
// ---------------------------------------------------------------------------
export type FieldState = "ok" | "missing" | "unreadable" | "ambiguous";

export interface MoneyRead { amount: number | null; state: FieldState; raw: string[] }
export interface TextRead { value: string | null; state: FieldState; raw: string[] }
export interface DateRead { iso: string | null; state: FieldState; raw: string[] }

const UNREADABLE_MARK = /(?:\?|؟|▯|■|�|x{2,}|غير\s*مقروء|مش\s*واضح|مطموس|مشوش|unreadable|illegible|smudged|blurred|n\/a)/iu;
const EMPTY_MARK = /^[-—–.]+$/u;

function readMoneyValues(values: string[]): MoneyRead {
  if (!values.length) return { amount: null, state: "missing", raw: [] };
  const meaningful = values.filter(value => !EMPTY_MARK.test(value.trim()));
  if (!meaningful.length) return { amount: null, state: "missing", raw: values };
  let unreadable = false;
  const amounts: number[] = [];
  for (const value of meaningful) {
    if (UNREADABLE_MARK.test(value)) { unreadable = true; continue; }
    const amount = parseMoneyText(value);
    if (amount === null) { unreadable = true; continue; }
    amounts.push(amount);
  }
  if (unreadable) return { amount: null, state: "unreadable", raw: meaningful };
  const distinct = [...new Set(amounts.map(amount => amount.toFixed(2)))];
  if (distinct.length > 1) return { amount: null, state: "ambiguous", raw: meaningful };
  return { amount: amounts[0], state: "ok", raw: meaningful };
}

function readTextValues(values: string[], compare: (value: string) => string = value => value.trim().toLowerCase()): TextRead {
  if (!values.length) return { value: null, state: "missing", raw: [] };
  const cleaned = values.map(value => value.trim()).filter(Boolean).map(value => value.slice(0, 200));
  if (!cleaned.length) return { value: null, state: "missing", raw: [] };
  const distinct = [...new Set(cleaned.map(compare))];
  if (distinct.length > 1) return { value: null, state: "ambiguous", raw: cleaned };
  return { value: cleaned[0], state: "ok", raw: cleaned };
}

function readDateValues(values: string[]): DateRead {
  if (!values.length) return { iso: null, state: "missing", raw: [] };
  const parsed = values.map(value => parseDateText(value));
  if (parsed.some(iso => iso === null)) return { iso: null, state: "unreadable", raw: values };
  const distinct = [...new Set(parsed as string[])];
  if (distinct.length > 1) return { iso: null, state: "ambiguous", raw: values };
  return { iso: distinct[0], state: "ok", raw: values };
}

export const FIELD_LABELS: Record<string, string> = {
  vendor: "اسم المورد",
  invoiceNumber: "رقم الفاتورة",
  dueDate: "تاريخ الاستحقاق",
  amount: "الإجمالي",
  net: "الصافي",
  vat: "الضريبة",
  currency: "العملة",
};

const FIELD_ALIASES: Record<string, string[]> = {
  vendor: ["vendor", "supplier", "seller", "merchant", "from", "اسم المورد", "المورد", "البائع", "المُورد"],
  invoiceNumber: ["invoice", "invoice_number", "invoice_no", "bill_number", "bill_no", "number", "document_number", "رقم الفاتورة", "الفاتورة", "رقم المستند", "رقم المذكرة"],
  dueDate: ["due_date", "due", "payment_due", "due_on", "تاريخ الاستحقاق", "الاستحقاق", "تاريخ السداد"],
  amount: ["total", "amount", "amount_due", "grand_total", "gross", "amount_egp", "total_amount", "الإجمالي", "الاجمالي", "إجمالي الفاتورة", "المبلغ الإجمالي", "المبلغ"],
  net: ["net", "subtotal", "net_amount", "before_tax", "excl_tax", "الصافي", "قبل الضريبة", "قيمة قبل الضريبة"],
  vat: ["vat", "tax", "vat_amount", "tax_amount", "vat_egp", "الضريبة", "قيمة الضريبة", "ضريبة القيمة المضافة"],
  currency: ["currency", "currency_code", "العملة"],
};

const normalizeKey = (key: string): string => key.trim().toLowerCase().replace(/[\s_.-]+/gu, "");
const ALIAS_INDEX: Map<string, string> = new Map(
  Object.entries(FIELD_ALIASES).flatMap(([field, aliases]) => aliases.map(alias => [normalizeKey(alias), field] as [string, string])),
);

function collectValues(row: Record<string, unknown>, field: string): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    if (ALIAS_INDEX.get(normalizeKey(key)) !== field) continue;
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (item === null || item === undefined) continue;
      const text = String(item).trim();
      if (text) values.push(text);
    }
  }
  return values;
}

/** Vendor identity for matching and dedupe; a proposal, never a merge. */
export function vendorKey(name: string | null | undefined): string {
  if (!name) return "";
  let text = String(name).normalize("NFKD").replace(/[\u0300-\u036f]/gu, "");
  text = text.replace(/[\u064B-\u065F\u0670\u0640]/gu, "").toLowerCase();
  text = text.replace(/#\s*\d{1,6}\s*$/u, "");
  text = text.replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/gu, " ").trim();
  text = text.replace(/\b(?:co|company|llc|ltd|limited|inc|incorporated|corp|sae)\b/gu, " ");
  text = text.replace(/\b(?:ش\s*م\s*م|ذ\s*م\s*م)\b/gu, " ");
  return text.replace(/\s+/gu, " ").trim();
}

export function invoiceKey(invoice: string | null | undefined): string {
  return normalizeDigitsText(String(invoice ?? "")).toUpperCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function normalizeCurrency(value: string | undefined): string {
  if (!value) return CURRENCY;
  const text = normalizeDigitsText(value).trim().toUpperCase();
  if (!text) return CURRENCY;
  if (/(?:^|\b)(?:EGP|LE|L\.E\.?)/u.test(text) || /(?:جنيه|ج\.م)/u.test(text)) return CURRENCY;
  return /^[A-Z]{3}$/u.test(text) ? text : text.slice(0, 8);
}

export interface PayableBill {
  /** 1-based position in the batch, after every source is combined. */
  seq: number;
  /** Source line (CSV line, row number). */
  line: number;
  vendor: string | null;
  invoiceNumber: string | null;
  dueDate: string | null;
  amount: number | null;
  /** net + VAT when the total is unreadable: a question, never the amount used. */
  amountHint: number | null;
  currency: string;
  currencyStated: boolean;
  missing: string[];
  unreadable: string[];
  ambiguous: string[];
  flags: string[];
}

/** One raw row (CSV row, JSON object, ap-processor staged row) to a bill. */
export function readPayableBill(raw: Record<string, unknown>, line: number, seq = 0): PayableBill {
  const text = (field: string, compare?: (value: string) => string): TextRead => readTextValues(collectValues(raw, field), compare);
  const money = (field: string): MoneyRead => readMoneyValues(collectValues(raw, field));
  const date = (field: string): DateRead => readDateValues(collectValues(raw, field));

  const vendor = text("vendor", vendorKey);
  const invoiceNumber = text("invoiceNumber", invoiceKey);
  const dueDate = date("dueDate");
  const amount = money("amount");
  const net = money("net");
  const vat = money("vat");
  const currencyValues = collectValues(raw, "currency");
  const currency = normalizeCurrency(currencyValues[0]);

  const label = (field: string): string => FIELD_LABELS[field] ?? field;
  const outcomes: Array<[string, FieldState]> = [
    ["vendor", vendor.state], ["invoiceNumber", invoiceNumber.state],
    ["dueDate", dueDate.state], ["amount", amount.state],
  ];
  const amountHint = amount.amount === null && net.amount !== null && vat.amount !== null
    ? fromMinor(toMinor(net.amount) + toMinor(vat.amount)) : null;
  const bill: PayableBill = {
    seq, line,
    vendor: vendor.value,
    invoiceNumber: invoiceNumber.value ? normalizeDigitsText(invoiceNumber.value) : null,
    dueDate: dueDate.iso,
    amount: amount.amount,
    amountHint,
    currency,
    currencyStated: currencyValues.length > 0,
    missing: outcomes.filter(([, state]) => state === "missing").map(([field]) => label(field)),
    unreadable: outcomes.filter(([, state]) => state === "unreadable").map(([field]) => label(field)),
    ambiguous: outcomes.filter(([, state]) => state === "ambiguous").map(([field]) => label(field)),
    flags: [],
  };
  if (dueDate.state === "missing") bill.flags.push("تاريخ الاستحقاق غير متاح");
  if (dueDate.state === "unreadable" || dueDate.state === "ambiguous") bill.flags.push("تاريخ الاستحقاق غير مقروء");
  if (!bill.currencyStated) bill.flags.push("العملة غير مذكورة؛ الدفعة بالجنيه المصري");
  if (amountHint !== null) {
    bill.flags.push("الصافي + الضريبة = " + formatEgp(amountHint) + "؛ مش هأخده كإجمالي");
  }
  return bill;
}

function parseBills(input: Pick<PaymentRunInput, "bills" | "billsCsv">): PayableBill[] {
  const bills: PayableBill[] = [];
  if (Array.isArray(input.bills)) input.bills.forEach((row, index) => bills.push(readPayableBill(row ?? {}, index + 2)));
  if (typeof input.billsCsv === "string" && input.billsCsv.trim()) {
    parseCsv(input.billsCsv).forEach((row, index) => bills.push(readPayableBill(row, index + 2)));
  }
  // A row with no recognizable field is not a bill: dropping it keeps a stray
  // line from becoming a phantom payment.
  const usable = bills.filter(bill =>
    !!bill.vendor || !!bill.invoiceNumber || bill.amount !== null || bill.unreadable.length > 0);
  usable.forEach((bill, index) => { bill.seq = index + 1; });
  return usable;
}

/** The reasons this bill cannot enter a payment run. Money first: it is what pays. */
export function billBlockers(bill: PayableBill): string[] {
  const out: string[] = [];
  if (!bill.vendor) out.push("اسم المورد غير متاح");
  if (!bill.invoiceNumber) out.push("رقم الفاتورة غير متاح");
  if (bill.amount === null) {
    const why = bill.unreadable.includes(FIELD_LABELS.amount) ? " (غير مقروء)"
      : bill.ambiguous.includes(FIELD_LABELS.amount) ? " (قيمتين مختلفتين)" : "";
    out.push("الإجمالي غير متاح" + why +
      (bill.amountHint !== null ? "؛ الصافي + الضريبة = " + formatEgp(bill.amountHint) : ""));
  }
  if (bill.currency !== CURRENCY) out.push("الفاتورة بعملة " + bill.currency + ": التحويل بسعر معتمد من المحاسب");
  return out;
}

// ---------------------------------------------------------------------------
// Dedupe: vendor + invoice number, never pay one bill twice
// ---------------------------------------------------------------------------
export interface KnownPaidInvoice { vendor?: string | null; invoiceNumber?: string | null }

export interface DuplicateBill {
  seq: number;
  line: number;
  vendor: string | null;
  invoiceNumber: string | null;
  /** The kept bill's seq; 0 means it was already paid. */
  keptSeq: number;
  reason: string;
}

export interface AlreadyPaidBill {
  seq: number;
  line: number;
  vendor: string | null;
  invoiceNumber: string | null;
  amount: number | null;
  reason: string;
}

function billScore(bill: PayableBill): number {
  let score = 0;
  if (billBlockers(bill).length === 0) score += 100;
  if (bill.amount !== null) score += 20;
  if (bill.dueDate) score += 5;
  return score;
}

const paidKey = (item: KnownPaidInvoice): string | null => {
  const vendor = item && item.vendor ? vendorKey(String(item.vendor)) : "";
  const invoice = item && item.invoiceNumber ? invoiceKey(String(item.invoiceNumber)) : "";
  return vendor && invoice ? vendor + "|" + invoice : null;
};

/**
 * Same vendor and invoice number is one bill. A bill already paid is never
 * kept, so it cannot enter the run at all.
 */
export function dedupePayableBills(bills: PayableBill[], knownPaid: KnownPaidInvoice[] = []): {
  kept: PayableBill[]; duplicates: DuplicateBill[]; alreadyPaid: AlreadyPaidBill[];
} {
  const paidKeys = new Set<string>();
  for (const item of knownPaid) {
    const key = paidKey(item);
    if (key) paidKeys.add(key);
  }
  const groups = new Map<string, PayableBill[]>();
  for (const bill of bills) {
    const key = bill.vendor && bill.invoiceNumber
      ? vendorKey(bill.vendor) + "|" + invoiceKey(bill.invoiceNumber)
      : "seq:" + bill.seq;
    const group = groups.get(key);
    if (group) group.push(bill);
    else groups.set(key, [bill]);
  }
  const kept: PayableBill[] = [];
  const duplicates: DuplicateBill[] = [];
  const alreadyPaid: AlreadyPaidBill[] = [];
  for (const [key, group] of groups) {
    const ordered = [...group].sort((a, b) => billScore(b) - billScore(a) || a.seq - b.seq);
    if (paidKeys.has(key)) {
      for (const bill of ordered) {
        alreadyPaid.push({
          seq: bill.seq, line: bill.line, vendor: bill.vendor, invoiceNumber: bill.invoiceNumber, amount: bill.amount,
          reason: "مسددة قبل كده (نفس المورد ورقم الفاتورة)؛ مش هتدفع تاني",
        });
      }
      continue;
    }
    const best = ordered[0];
    kept.push(best);
    for (const bill of ordered.slice(1)) {
      duplicates.push({
        seq: bill.seq, line: bill.line, vendor: bill.vendor, invoiceNumber: bill.invoiceNumber, keptSeq: best.seq,
        reason: "مكررة لبند " + best.seq + " (نفس المورد ورقم الفاتورة)",
      });
    }
  }
  kept.sort((a, b) => a.seq - b.seq);
  duplicates.sort((a, b) => a.seq - b.seq);
  alreadyPaid.sort((a, b) => a.seq - b.seq);
  return { kept, duplicates, alreadyPaid };
}

// ---------------------------------------------------------------------------
// Cash coverage: unknown is unknown, never "enough"
// ---------------------------------------------------------------------------
export interface CashInput {
  /** The account balance the owner states, or the cash on hand at the payment date. */
  balanceEgp?: number | string | null;
  /** The low end of the forecast, when the cash-flow snapshot has one. */
  lowEgp?: number | string | null;
  asOf?: string | null;
}

export interface CashPosition {
  supplied: boolean;
  balanceEgp: number | null;
  lowEgp: number | null;
  asOf: string | null;
  notes: string[];
}

export type CoverageState = "covered" | "tight" | "shortfall" | "unknown";

export interface CashCoverage {
  state: CoverageState;
  totalEgp: number | null;
  balanceEgp: number | null;
  lowEgp: number | null;
  /** balance - total; negative in a shortfall. */
  remainingEgp: number | null;
  /** total - balance, when the balance is short. */
  shortfallEgp: number | null;
  /** total - low end, when the worst case is short. */
  worstCaseGapEgp: number | null;
  note: string;
  document: string;
}

function cashAmount(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return parseMoneyText(String(value));
}

export function normalizeCash(input: CashInput | null | undefined): CashPosition {
  const notes: string[] = [];
  const balance = cashAmount(input?.balanceEgp);
  if (input?.balanceEgp !== undefined && input?.balanceEgp !== null && input?.balanceEgp !== "" && balance === null) {
    notes.push("الرصيد المذكور غير مفهوم أو بعملة غير الجنيه المصري؛ اتعاملت معاه كغير متاح، ومش هفترض رقم.");
  }
  const low = cashAmount(input?.lowEgp);
  if (input?.lowEgp !== undefined && input?.lowEgp !== null && input?.lowEgp !== "" && low === null) {
    notes.push("أقل تقدير للرصيد غير مفهوم؛ اتعاملت معاه كغير متاح.");
  }
  return {
    supplied: balance !== null,
    balanceEgp: balance,
    lowEgp: low,
    asOf: input?.asOf ? String(input.asOf).slice(0, 32) : null,
    notes,
  };
}

export function assessCashCoverage(totalEgp: number | null, cash: CashPosition): CashCoverage {
  const base = { totalEgp, balanceEgp: cash.balanceEgp, lowEgp: cash.lowEgp, remainingEgp: null, shortfallEgp: null, worstCaseGapEgp: null };
  if (totalEgp === null) {
    return {
      ...base, state: "unknown",
      note: "مفيش مبلغ دفعة محسوب، فمش هقدر أقول حاجة عن الكاش.",
      document: "لا توجد دفعة قابلة للتنفيذ؛ لا يمكن تقييم التغطية النقدية.",
    };
  }
  if (cash.balanceEgp === null) {
    return {
      ...base, state: "unknown",
      note: "رصيد الحساب " + NOT_AVAILABLE + " عندي، فمش هقترح دفعة قبل ما تبعتلي الرصيد الحالي — مش هفترض إنه كافي.",
      document: "الرصيد الحالي غير متاح: لا يمكن الحكم على تغطية الدفعة، ولا يُفترض أن الرصيد كافٍ. أرسل رصيد الحساب أو لمحة الكاش.",
    };
  }
  const balance = cash.balanceEgp;
  const lowSupplied = cash.lowEgp !== null;
  const low = Math.min(cash.lowEgp ?? balance, balance);
  const remaining = fromMinor(toMinor(balance) - toMinor(totalEgp));
  if (toMinor(balance) < toMinor(totalEgp)) {
    const gap = fromMinor(toMinor(totalEgp) - toMinor(balance));
    return {
      ...base, lowEgp: low, remainingEgp: remaining, shortfallEgp: gap, worstCaseGapEgp: fromMinor(toMinor(totalEgp) - toMinor(low)),
      state: "shortfall",
      note: "الرصيد " + formatEgp(balance) + " أقل من الدفعة " + formatEgp(totalEgp) + " بـ " + formatEgp(gap) + "؛ مش هقترح دفعة ناقصة.",
      document: "الرصيد " + formatEgp(balance) + " لا يغطي الدفعة " + formatEgp(totalEgp) + " (عجز " + formatEgp(gap) + ").",
    };
  }
  if (toMinor(low) < toMinor(totalEgp)) {
    const gap = fromMinor(toMinor(totalEgp) - toMinor(low));
    return {
      ...base, lowEgp: low, remainingEgp: remaining, worstCaseGapEgp: gap,
      state: "tight",
      note: "الرصيد " + formatEgp(balance) + " يكفي الدفعة، وبعدها يفضل " + formatEgp(remaining) +
        "، بس في أسوأ تقدير (" + formatEgp(low) + ") ممكن تعجز " + formatEgp(gap) + ". راجع قبل التنفيذ.",
      document: "الرصيد يكفي في التقدير المتوسط (" + formatEgp(balance) + ")، لكن أقل تقدير " + formatEgp(low) +
        " أقل من الدفعة بـ " + formatEgp(gap) + ". التغطية غير مضمونة في أسوأ تقدير.",
    };
  }
  return {
    ...base, lowEgp: low, remainingEgp: remaining,
    state: "covered",
    note: "الرصيد " + formatEgp(balance) + " يغطي الدفعة، وبعدها يفضل " + formatEgp(remaining) + ".",
    document: lowSupplied
      ? "الرصيد " + formatEgp(balance) + " يغطي الدفعة حتى في أقل تقدير (" + formatEgp(low) + ")."
      : "الرصيد " + formatEgp(balance) + " يغطي الدفعة. أسوأ تقدير " + NOT_AVAILABLE + ": لم يُقدَّم أقل تقدير للرصيد.",
  };
}

// ---------------------------------------------------------------------------
// The payment run
// ---------------------------------------------------------------------------
export type DueState = "past_due" | "due_soon" | "later" | "no_due_date";

export interface RunBill {
  seq: number;
  vendor: string;
  invoiceNumber: string;
  dueDate: string | null;
  amount: number;
  state: DueState;
  daysLate: number | null;
  flags: string[];
}

export interface RunGroup {
  vendor: string;
  amount: number;
  count: number;
  bills: RunBill[];
}

export type RunStatus = "staged_for_review" | "cash_required" | "cash_shortfall" | "nothing_to_pay";

export interface PaymentRun {
  tenantSlug: string;
  preparedOn: string;
  paymentDate: string;
  status: RunStatus;
  /** True only when bills exist and the cash check allows a proposal. */
  proposed: boolean;
  currency: typeof CURRENCY;
  timeZone: typeof TIME_ZONE;
  cash: CashCoverage;
  bills: RunBill[];
  groups: RunGroup[];
  credits: Array<{ seq: number; vendor: string; invoiceNumber: string; amount: number }>;
  held: Array<{ seq: number; line: number; vendor: string | null; invoiceNumber: string | null; amount: number | null; reasons: string[]; unreadable: string[] }>;
  duplicates: DuplicateBill[];
  alreadyPaid: AlreadyPaidBill[];
  totalEgp: number | null;
  count: number;
  vendors: number;
  questions: string[];
  execution: {
    performedBy: "owner";
    methods: string[];
    bankCall: false;
    paymentFunction: false;
    ledgerWrite: false;
  };
}

export interface PaymentRunInput {
  tenantSlug: string;
  bills?: Array<Record<string, unknown>>;
  billsCsv?: string;
  knownPaidInvoices?: KnownPaidInvoice[];
  cash?: CashInput | null;
  paymentDate?: string | null;
  now: Date;
}

const DUE_LABELS: Record<DueState, string> = {
  past_due: "متأخرة",
  due_soon: "مستحقة قريبًا",
  later: "لاحقًا",
  no_due_date: "بدون تاريخ استحقاق",
};

function dueStateFor(dueDate: string | null, today: string, paymentDate: string): DueState {
  if (!dueDate) return "no_due_date";
  if (dueDate < today) return "past_due";
  return dueDate <= addDays(paymentDate, 7) ? "due_soon" : "later";
}

function sumMinor(values: number[]): number | null {
  return values.length ? fromMinor(values.reduce((sum, value) => sum + toMinor(value), 0)) : null;
}

export function assemblePaymentRun(input: PaymentRunInput): PaymentRun {
  assertTenant(input.tenantSlug);
  const now = input.now ?? new Date();
  const today = cairoDate(now);
  const paymentDate = input.paymentDate && parseDateText(input.paymentDate) ? parseDateText(input.paymentDate)! : today;
  const bills = parseBills(input);
  if (!bills.length) throw new PayBillsInputError("no_bills");
  const { kept, duplicates, alreadyPaid } = dedupePayableBills(bills, input.knownPaidInvoices ?? []);

  const held: PaymentRun["held"] = [];
  const credits: PaymentRun["credits"] = [];
  const runBills: RunBill[] = [];
  for (const bill of kept) {
    const blockers = billBlockers(bill);
    if (blockers.length) {
      held.push({
        seq: bill.seq, line: bill.line, vendor: bill.vendor, invoiceNumber: bill.invoiceNumber,
        amount: bill.amount, reasons: blockers, unreadable: bill.unreadable,
      });
      continue;
    }
    if (bill.amount! <= 0) {
      credits.push({ seq: bill.seq, vendor: bill.vendor!, invoiceNumber: bill.invoiceNumber!, amount: bill.amount! });
      continue;
    }
    const state = dueStateFor(bill.dueDate, today, paymentDate);
    runBills.push({
      seq: bill.seq, vendor: bill.vendor!, invoiceNumber: bill.invoiceNumber!, dueDate: bill.dueDate,
      amount: bill.amount!, state,
      daysLate: state === "past_due" && bill.dueDate ? daysBetween(bill.dueDate, today) : null,
      flags: bill.flags,
    });
  }

  const totalEgp = sumMinor(runBills.map(bill => bill.amount));
  const cashPosition = normalizeCash(input.cash);
  const cash = assessCashCoverage(totalEgp, cashPosition);
  const status: RunStatus = !runBills.length ? "nothing_to_pay"
    : cash.state === "unknown" ? "cash_required"
      : cash.state === "shortfall" ? "cash_shortfall"
        : "staged_for_review";
  const proposed = status === "staged_for_review";

  const rank: Record<DueState, number> = { past_due: 0, due_soon: 1, later: 2, no_due_date: 3 };
  const groups = new Map<string, RunGroup>();
  for (const bill of runBills) {
    const key = vendorKey(bill.vendor);
    const group = groups.get(key) ?? { vendor: bill.vendor, amount: 0, count: 0, bills: [] };
    group.bills.push(bill);
    group.amount = fromMinor(toMinor(group.amount) + toMinor(bill.amount));
    group.count += 1;
    groups.set(key, group);
  }
  const orderedGroups = [...groups.values()]
    .map(group => ({ ...group, bills: group.bills.sort((a, b) => rank[a.state] - rank[b.state] || (b.daysLate ?? 0) - (a.daysLate ?? 0)) }))
    .sort((a, b) => Math.min(...a.bills.map(bill => rank[bill.state])) - Math.min(...b.bills.map(bill => rank[bill.state]))
      || (b.bills[0]?.daysLate ?? 0) - (a.bills[0]?.daysLate ?? 0)
      || (a.bills[0]?.dueDate ?? "9999-12-31").localeCompare(b.bills[0]?.dueDate ?? "9999-12-31")
      || a.vendor.localeCompare(b.vendor));

  const questions: string[] = [];
  if (cash.state === "unknown" && runBills.length) {
    questions.push("رصيد الحساب " + NOT_AVAILABLE + ": ابعت الرصيد الحالي (أو لمحة الكاش) قبل أي اعتماد للدفعة.");
  }
  if (cash.state === "shortfall" && cash.shortfallEgp !== null) {
    questions.push("الرصيد أقل من الدفعة بـ " + formatEgp(cash.shortfallEgp) + ": قلل الدفعة أو وفّر الرصيد قبل الاعتماد.");
  }
  for (const bill of held) {
    questions.push("بند " + bill.seq + " (" + (bill.vendor ?? NOT_AVAILABLE) + "، فاتورة " + (bill.invoiceNumber ?? NOT_AVAILABLE) + "): " + bill.reasons.join("؛ "));
  }
  for (const bill of runBills.filter(bill => bill.state === "no_due_date")) {
    questions.push(bill.vendor + " · فاتورة " + bill.invoiceNumber + ": تاريخ الاستحقاق " + NOT_AVAILABLE + ". إمتى مستحقة؟");
  }
  for (const note of cashPosition.notes) questions.push(note);
  const capped = questions.slice(0, 12);
  if (questions.length > 12) capped.push("و" + (questions.length - 12) + " سؤال آخر في الدفعة الكاملة.");

  return {
    tenantSlug: input.tenantSlug,
    preparedOn: today,
    paymentDate,
    status,
    proposed,
    currency: CURRENCY,
    timeZone: TIME_ZONE,
    cash,
    bills: runBills,
    groups: orderedGroups,
    credits,
    held,
    duplicates,
    alreadyPaid,
    totalEgp,
    count: runBills.length,
    vendors: orderedGroups.length,
    questions: capped,
    execution: {
      performedBy: "owner",
      methods: ["تحويل بنكي من حساب المنشأة", "إنستاباي"],
      bankCall: false,
      paymentFunction: false,
      ledgerWrite: false,
    },
  };
}

// ---------------------------------------------------------------------------
// Rendering (MSA run sheet and execution checklist; Egyptian spoken summary)
// ---------------------------------------------------------------------------
const cell = (value: string | number | null | undefined): string =>
  String(value ?? NOT_AVAILABLE).replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");

const COVERAGE_LABELS: Record<CoverageState, string> = {
  covered: "مغطاة",
  tight: "ضيقة (غير مضمونة في أسوأ تقدير)",
  shortfall: "عجز",
  unknown: "غير متاح",
};

function dueLabel(bill: RunBill): string {
  if (bill.state === "past_due" && bill.daysLate !== null) return "متأخرة " + bill.daysLate + " يوم";
  return DUE_LABELS[bill.state];
}

export function renderPaymentRun(run: PaymentRun): string {
  const out: string[] = [];
  out.push("# دفعة الموردين", "");
  out.push("- المنشأة: " + run.tenantSlug);
  out.push("- تاريخ الإعداد: " + run.preparedOn + " (" + TIME_ZONE + ")");
  out.push("- تاريخ الدفعة: " + run.paymentDate);
  out.push("- العملة: EGP (الجنيه المصري)");
  out.push("- الحالة: " + (run.proposed
    ? "دفعة مجهزة للمراجعة. **لم يتم أي تحويل، ولم يتم أي خصم، ولم تتم أي كتابة في الدفتر.**"
    : run.status === "cash_required"
      ? "**متوقفة: الرصيد النقدي غير متاح.** لم يتم تجهيز دفعة ولا مهمة اعتماد."
      : run.status === "cash_shortfall"
        ? "**متوقفة: الرصيد لا يغطي الدفعة.** لم يتم تجهيز دفعة ولا مهمة اعتماد."
        : "لا توجد فواتير قابلة للدفع في المدخلات. لم يتم تجهيز دفعة."), "");

  out.push("## الموقف النقدي", "");
  out.push("- إجمالي الدفعة: " + formatEgp(run.totalEgp));
  out.push("- الرصيد المتاح: " + formatEgp(run.cash.balanceEgp));
  out.push("- بعد الدفعة: " + (run.cash.remainingEgp !== null && run.cash.remainingEgp < 0
    ? "عجز " + formatEgp(-run.cash.remainingEgp)
    : formatEgp(run.cash.remainingEgp)));
  out.push("- التقييم: " + COVERAGE_LABELS[run.cash.state]);
  out.push("- " + run.cash.document, "");

  out.push("## جدول الدفعة", "");
  if (!run.bills.length) out.push("لا توجد فواتير قابلة للدفع.", "");
  else {
    out.push("| # | المورد | الفاتورة | الاستحقاق | المبلغ (EGP) | الحالة | ملاحظات |");
    out.push("|---|---|---|---|---|---|---|");
    for (const bill of run.bills) {
      out.push("| " + [
        bill.seq, cell(bill.vendor), cell(bill.invoiceNumber), bill.dueDate ?? NOT_AVAILABLE,
        formatEgp(bill.amount), dueLabel(bill), bill.flags.length ? bill.flags.join("؛ ") : "—",
      ].join(" | ") + " |");
    }
    out.push("", "**إجمالي الدفعة: " + formatEgp(run.totalEgp) + " عبر " + run.count + " فاتورة لـ " + run.vendors + " مورد.**", "");
  }

  out.push("## الإجمالي لكل مورد", "");
  if (!run.groups.length) out.push("لا يوجد.");
  else {
    out.push("| المورد | الفواتير | الإجمالي (EGP) | أقرب استحقاق |");
    out.push("|---|---|---|---|");
    for (const group of run.groups) {
      const due = group.bills.map(bill => bill.dueDate).filter((value): value is string => !!value).sort()[0] ?? NOT_AVAILABLE;
      out.push("| " + cell(group.vendor) + " | " + group.count + " | " + formatEgp(group.amount) + " | " + due + " |");
    }
  }
  out.push("");

  out.push("## اعتمادات منفصلة", "");
  out.push("1. **اعتماد الدفعة:** مهمة `company_tasks` منفصلة في حالة `review`. اعتمادها يعني أنك راجعت قائمة الفواتير والمبالغ.");
  out.push("2. **اعتماد التنفيذ:** مهمة ثانية منفصلة، بعد الأولى. اعتمادها يسجّل أنك نفذت التحويل بنفسك، وليس تنفيذًا من ميزان.");
  out.push("3. التنفيذ: المالك من حساب المنشأة البنكي أو من إنستاباي. ميزان لا يدفع ولا يحتفظ ببيانات الحسابات.", "");

  if (run.held.length) {
    out.push("## فواتير موقوفة (تحتاج مراجعتك)", "");
    for (const bill of run.held.slice(0, LIST_CAP)) {
      out.push("- بند " + bill.seq + " · " + (bill.vendor ?? NOT_AVAILABLE) + " · فاتورة " + (bill.invoiceNumber ?? NOT_AVAILABLE) + ": " + bill.reasons.join("؛ "));
    }
    if (run.held.length > LIST_CAP) out.push("- وغيرها " + (run.held.length - LIST_CAP) + " فاتورة.");
    out.push("");
  }
  if (run.duplicates.length) {
    out.push("## فواتير مكررة (مستبعدة)", "");
    for (const row of run.duplicates.slice(0, LIST_CAP)) {
      out.push("- بند " + row.seq + " · " + (row.vendor ?? NOT_AVAILABLE) + " · فاتورة " + (row.invoiceNumber ?? NOT_AVAILABLE) + ": " + row.reason);
    }
    if (run.duplicates.length > LIST_CAP) out.push("- وغيرها " + (run.duplicates.length - LIST_CAP) + " فاتورة.");
    out.push("");
  }
  if (run.alreadyPaid.length) {
    out.push("## مسددة سابقًا (لن تُدفع مرة أخرى)", "");
    for (const row of run.alreadyPaid.slice(0, LIST_CAP)) {
      out.push("- بند " + row.seq + " · " + (row.vendor ?? NOT_AVAILABLE) + " · فاتورة " + (row.invoiceNumber ?? NOT_AVAILABLE) + ": " + formatEgp(row.amount) + " — " + row.reason);
    }
    if (run.alreadyPaid.length > LIST_CAP) out.push("- وغيرها " + (run.alreadyPaid.length - LIST_CAP) + " فاتورة.");
    out.push("");
  }
  if (run.credits.length) {
    out.push("## إشعارات دائنة (لا تُخصم تلقائيًا)", "");
    for (const credit of run.credits) {
      out.push("- " + credit.vendor + " · فاتورة " + credit.invoiceNumber + ": " + formatEgp(-credit.amount) + " دائن. القرار لك.");
    }
    out.push("");
  }

  out.push("## أسئلة لك", "");
  if (!run.questions.length) out.push("لا يوجد.");
  else run.questions.forEach((question, index) => out.push((index + 1) + ". " + question));
  out.push("");

  out.push("## حدود هذه الدفعة", "");
  out.push("- هذه ورقة تجهيز دفعة للمراجعة، وليست تحويلًا ولا أمر دفع ولا قيدًا في الدفتر.");
  out.push("- الرصيد المذكور من المالك أو من لمحة الكاش، وليس رصيدًا حيًا من البنك؛ ميزان لا يقرأ حسابك البنكي.");
  out.push("- ميزان لا يحتفظ ببيانات حسابات الموردين البنكية، والدفع يتم من حسابك أنت.");
  out.push("- بعد التحويل، سجّل العملية في دفترك أو عند محاسبك.");
  return out.join("\n");
}

export function renderExecutionChecklist(run: PaymentRun): string {
  const out: string[] = [];
  out.push("# تنفيذ دفعة الموردين — قائمة تحقق", "");
  out.push("- المنشأة: " + run.tenantSlug);
  out.push("- تاريخ الدفعة: " + run.paymentDate);
  out.push("- إجمالي الدفعة: " + formatEgp(run.totalEgp) + " عبر " + run.count + " فاتورة.");
  out.push("- الرصيد وقت التجهيز: " + formatEgp(run.cash.balanceEgp) + " (" + COVERAGE_LABELS[run.cash.state] + ").", "");
  out.push("> **لا تنفذ قبل اعتماد الدفعة.** اعتماد الدفعة أمر، واعتماد التنفيذ أمر آخر.", "");
  out.push("## لكل مورد", "");
  if (!run.groups.length) out.push("لا يوجد.");
  else {
    out.push("| المورد | الإجمالي (EGP) | الفواتير |");
    out.push("|---|---|---|");
    for (const group of run.groups) {
      out.push("| " + cell(group.vendor) + " | " + formatEgp(group.amount) + " | " +
        cell(group.bills.map(bill => bill.invoiceNumber).join("، ")) + " |");
    }
  }
  out.push("");
  out.push("## بعد التحويل", "");
  out.push("- حوّل كل مورد مرة واحدة بالمبلغ المكتوب، من حساب المنشأة أو إنستاباي.");
  out.push("- لكل تحويل سجّل: المورد، المبلغ، التاريخ، ورقم العملية من البنك أو إنستاباي.");
  out.push("- لو تحويل فشل أو رجع، لا تعيده من غير مراجعة، وسجله هنا.");
  out.push("- لا توجد بيانات حسابات بنكية في ميزان: بيانات التحويل من المورد المستلم نفسه.");
  out.push("- اعتماد التنفيذ هنا يعني أنك سجلت أنك نفذت، وميزان لا ينفذ.");
  return out.join("\n");
}

export function payRunSummaryEgyptianAr(run: PaymentRun): string {
  const parts: string[] = [];
  if (run.count) {
    parts.push("عندك دفعة موردين " + formatEgp(run.totalEgp) + " عبر " + run.count + " فاتورة لـ " + run.vendors + " مورد.");
  } else {
    parts.push("مفيش فواتير قابلة للدفع في اللي بعته.");
  }
  if (run.cash.state === "unknown") parts.push("رصيد الحساب " + NOT_AVAILABLE + " عندي، فمش هقترح دفعة قبل ما تبعتلي الرصيد — ومش هفترض إنه كافي.");
  else if (run.cash.state === "shortfall") parts.push(run.cash.note);
  else {
    parts.push("الرصيد المتاح " + formatEgp(run.cash.balanceEgp) + "، وبعد الدفعة يفضل " + formatEgp(run.cash.remainingEgp) + ".");
    if (run.cash.state === "tight") parts.push("بس في أسوأ تقدير ممكن تعجز " + formatEgp(run.cash.worstCaseGapEgp) + "، فراجع قبل التنفيذ.");
  }
  if (run.duplicates.length) parts.push("و" + run.duplicates.length + " فاتورة مكررة اتشالت.");
  if (run.alreadyPaid.length) parts.push("و" + run.alreadyPaid.length + " فاتورة مسددة قبل كده مش هتدفع تاني.");
  if (run.held.length) parts.push("فيه " + run.held.length + " فاتورة موقوفة محتاجة منك.");
  parts.push(run.proposed
    ? "جهزت مهمتين اعتماد منفصلتين: اعتماد الدفعة، وبعده اعتماد التنفيذ. الدفع نفسه منك إنت من البنك أو إنستاباي، وميزان ما بيدفعش."
    : "مفيش دفعة اتجهزت ولا مهمة اعتماد.");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Persistence: document index + two review tasks. No payment, no bank call.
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

export interface PayBillsDocumentRow {
  id: string;
  kind: string;
  title: string;
  reference: string | null;
  created_at: number;
}

/** Tenant-scoped read of this skill's index rows in `business_documents`. */
export async function readPayBillsDocuments(env: PayBillsEnv, tenantSlug: string, limit = 100): Promise<PayBillsDocumentRow[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return [];
  const capped = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  try {
    const rows = await env.DB.prepare(
      "SELECT id,kind,title,reference,created_at FROM business_documents WHERE tenant_slug=? AND reference LIKE 'pay:%' ORDER BY created_at DESC,id LIMIT ?",
    ).bind(tenantSlug, capped).all<PayBillsDocumentRow>();
    return rows.results;
  } catch {
    // Migration 025 may not be applied: the index is then simply unavailable.
    return [];
  }
}

export interface PayBillsTaskRow {
  id: string;
  role: string;
  state: string;
  brief: string;
  result: string | null;
}

/** Tenant-scoped re-read of one approval task. */
export async function readPayBillsTask(env: PayBillsEnv, tenantSlug: string, taskId: string): Promise<PayBillsTaskRow | null> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug) || !ID_PATTERN.test(taskId)) return null;
  try {
    return await env.DB.prepare("SELECT id,role,state,brief,result FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(taskId, tenantSlug).first<PayBillsTaskRow>();
  } catch {
    return null;
  }
}

async function insertReviewTask(env: PayBillsEnv, tenantSlug: string, id: string, brief: string, result: string): Promise<boolean> {
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(id, tenantSlug, PAY_BILLS_SKILL_ID, brief, result, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(id, tenantSlug).first<{ state: string }>();
    return task?.state === "review";
  } catch {
    return false;
  }
}

export interface StagePaymentRunInput {
  bills?: Array<Record<string, unknown>>;
  billsCsv?: string;
  knownPaidInvoices?: KnownPaidInvoice[];
  cash?: CashInput | null;
  paymentDate?: string | null;
  /** The approved ap-processor memo task these bills come from, when they do. */
  approvedTaskId?: string | null;
  idempotencyKey?: string;
  now?: Date;
}

export interface StagedPaymentRun {
  ok: boolean;
  detail: string;
  status: RunStatus | "not_staged";
  proposed: boolean;
  /** Always false: there is no payment function in this skill. */
  payment: false;
  /** Always false: there is no bank call in this skill. */
  bankCall: false;
  /** Always false: there is no ledger write in this skill. */
  ledgerWrite: false;
  documentId?: string;
  reference?: string;
  runTaskId?: string | null;
  executionTaskId?: string | null;
  verified?: boolean;
  run?: PaymentRun;
}

export async function stagePaymentRun(env: PayBillsEnv, tenantSlug: string, input: StagePaymentRunInput): Promise<StagedPaymentRun> {
  const fail = (detail: string): StagedPaymentRun =>
    ({ ok: false, detail, status: "not_staged", proposed: false, payment: false, bankCall: false, ledgerWrite: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");

  // The coding gate comes first: billing rows are only trusted as approved
  // when the ap-processor memo task is approved for this tenant.
  if (input.approvedTaskId !== undefined && input.approvedTaskId !== null && input.approvedTaskId !== "") {
    if (!ID_PATTERN.test(input.approvedTaskId)) return fail("bills_task_not_found");
    const task = await env.DB.prepare("SELECT id,role,state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(input.approvedTaskId, tenantSlug).first<{ id: string; role: string; state: string }>();
    if (!task) return fail("bills_task_not_found");
    if (task.role !== BILLS_APPROVAL_ROLE) return fail("bills_task_not_ap");
    if (task.state !== "approved") return fail("bills_not_approved");
  }

  const now = input.now ?? new Date();
  let run: PaymentRun;
  try {
    run = assemblePaymentRun({
      tenantSlug,
      bills: input.bills,
      billsCsv: input.billsCsv,
      knownPaidInvoices: input.knownPaidInvoices,
      cash: input.cash,
      paymentDate: input.paymentDate,
      now,
    });
  } catch (error) {
    return fail(error instanceof PayBillsInputError ? error.message : "payment_run_failed");
  }

  if (!run.proposed) {
    return {
      ok: true,
      detail: run.status === "cash_required" ? "الرصيد النقدي غير متاح: مفيش دفعة اتجهزت ومفيش مهمة اعتماد."
        : run.status === "cash_shortfall" ? "الرصيد لا يغطي الدفعة: مفيش دفعة اتجهزت ومفيش مهمة اعتماد."
          : "مفيش فواتير قابلة للدفع: مفيش دفعة اتجهزت.",
      status: run.status, proposed: false, payment: false, bankCall: false, ledgerWrite: false, run,
    };
  }

  const runText = renderPaymentRun(run);
  const executionText = renderExecutionChecklist(run);
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug,
    bills: input.bills ?? [], csv: input.billsCsv ?? null,
    paid: input.knownPaidInvoices ?? [], cash: input.cash ?? null,
    pay: input.paymentDate ?? null, approved: input.approvedTaskId ?? null,
  }));
  const idempotencyKey = input.idempotencyKey ?? "pay:" + fingerprint;
  const documentId = await derivedId("doc-", "pay-the-bills-run-v1", tenantSlug, idempotencyKey);
  const reference = ("pay:" + run.preparedOn + ";run:" + documentId).slice(0, 256);
  const title = ("دفعة الموردين " + run.preparedOn + " — " + run.count + " فاتورة " + formatEgp(run.totalEgp)).slice(0, 200);
  try {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)",
    ).bind(documentId, tenantSlug, "report", title, reference).run();
  } catch {
    return fail("document_store_unavailable");
  }
  // Success is proven by a tenant-scoped re-read, not by the insert's return.
  const savedDocument = await env.DB.prepare(
    "SELECT id,kind,title FROM business_documents WHERE id=? AND tenant_slug=?",
  ).bind(documentId, tenantSlug).first<{ id: string; kind: string; title: string }>();
  if (!savedDocument) return fail("document_not_verified");

  // Gate one: the run approval. It approves the list; it does not pay.
  const runTaskId = "owner-" + await sha256Hex(JSON.stringify(["pay-the-bills-run-review-v1", tenantSlug, documentId]));
  const runBrief = ("مراجعة دفعة الموردين " + run.preparedOn + ": " + formatEgp(run.totalEgp) + " عبر " + run.count +
    " فاتورة لـ " + run.vendors + " مورد. اعتماد الدفعة مش اعتماد تنفيذها، وميزان ما بيدفعش.").slice(0, 1000);
  const queuedRun = await insertReviewTask(env, tenantSlug, runTaskId, runBrief, runText);

  // Gate two: the execution approval, separate and after the first. It only
  // records what the owner did at the bank or on InstaPay.
  let executionTaskId: string | null = null;
  let queuedExecution = false;
  if (queuedRun) {
    executionTaskId = "owner-" + await sha256Hex(JSON.stringify(["pay-the-bills-execution-review-v1", tenantSlug, runTaskId]));
    const executionBrief = ("تنفيذ دفعة الموردين " + run.preparedOn + " بعد اعتمادها: " + formatEgp(run.totalEgp) +
      ". التنفيذ من المالك من البنك أو إنستاباي، والتسجيل هنا. ميزان ما بيدفعش.").slice(0, 1000);
    queuedExecution = await insertReviewTask(env, tenantSlug, executionTaskId, executionBrief, executionText);
  }

  return {
    ok: true,
    detail: "تم تجهيز دفعة الموردين" +
      (queuedRun ? " ومهمة اعتماد الدفعة" : " (مهمة اعتماد الدفعة لم تُدرج)") +
      (queuedExecution ? " ومهمة اعتماد التنفيذ" : "") +
      ". مفيش تحويل ولا دفع ولا كتابة في الدفتر.",
    status: RUN_STATUS,
    proposed: true,
    payment: false,
    bankCall: false,
    ledgerWrite: false,
    documentId,
    reference,
    runTaskId: queuedRun ? runTaskId : null,
    executionTaskId: queuedExecution ? executionTaskId : null,
    verified: true,
    run,
  };
}

export interface ExecutionGate {
  found: boolean;
  runTaskId: string;
  executionTaskId: string;
  runState: string | null;
  executionState: string | null;
  runApproved: boolean;
  executionApproved: boolean;
  /** Both approvals done. Even then, this skill performs nothing. */
  ready: boolean;
  separateApprovals: 2;
  performedByThisSkill: false;
  bankCall: false;
  note: string;
}

/**
 * Reads the two approval tasks and reports where they stand. It changes
 * nothing: the payment is the owner's action outside Mizan.
 */
export async function executionGate(env: PayBillsEnv, tenantSlug: string, runTaskId: string, executionTaskId: string): Promise<ExecutionGate> {
  const empty: ExecutionGate = {
    found: false, runTaskId, executionTaskId, runState: null, executionState: null,
    runApproved: false, executionApproved: false, ready: false, separateApprovals: 2,
    performedByThisSkill: false, bankCall: false,
    note: "مفيش اعتمادين مقروءين: اعتماد الدفعة وبعده اعتماد التنفيذ حاجتين منفصلتين.",
  };
  if (!TENANT_SLUG_PATTERN.test(tenantSlug) || !ID_PATTERN.test(runTaskId) || !ID_PATTERN.test(executionTaskId)) return empty;
  let run: { state: string } | null = null;
  let execution: { state: string } | null = null;
  try {
    run = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=? AND role=?")
      .bind(runTaskId, tenantSlug, PAY_BILLS_SKILL_ID).first<{ state: string }>();
    execution = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=? AND role=?")
      .bind(executionTaskId, tenantSlug, PAY_BILLS_SKILL_ID).first<{ state: string }>();
  } catch {
    return empty;
  }
  if (!run && !execution) return empty;
  const runApproved = run?.state === "approved";
  const executionApproved = execution?.state === "approved";
  return {
    found: true, runTaskId, executionTaskId,
    runState: run?.state ?? null, executionState: execution?.state ?? null,
    runApproved, executionApproved,
    ready: runApproved && executionApproved,
    separateApprovals: 2,
    performedByThisSkill: false,
    bankCall: false,
    note: !runApproved
      ? "الدفعة لسه محتاجة اعتمادها الأول؛ اعتماد التنفيذ مش بديل عنه."
      : !executionApproved
        ? "الدفعة معتمدة. اعتماد التنفيذ منفصل ولسه مفتوح، والتنفيذ نفسه منك إنت."
        : "الاعتمادات التانية تمت. ميزان ما نفذش ولا دفع: التحويل من البنك أو إنستاباي كان بإيدك.",
  };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const payTheBillsLabel: readonly [string, string] = [
  "دفع الفواتير",
  "تاخد فواتير الموردين المعتمدة من مذكرة القيد أو CSV، تشيل المكرر والمسدد قبل كده، تفحص التغطية النقدية (وترفض الاقتراح لو الرصيد غير متاح)، وتجهز دفعة بمبالغ بالجنيه المصري لكل مورد مع مهمتي اعتماد منفصلتين: اعتماد الدفعة واعتماد التنفيذ. مفيش تحويل بنكي ولا دفع ولا كتابة في الدفتر.",
];

function briefInput(brief: string): Record<string, unknown> | null {
  const text = String(brief ?? "").trim();
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Not JSON: a bills CSV is the normal voice/WhatsApp input.
  }
  const first = text.split(/\r?\n/u)[0] ?? "";
  if (/[,;\t]/u.test(first) && /(invoice|vendor|supplier|total|due|فاتورة|مورد|إجمالي|استحقاق)/iu.test(first)) {
    return { billsCsv: text };
  }
  return null;
}

/**
 * `brief` is the JSON the owner chat prepares:
 * `{ bills?: [...], billsCsv?, knownPaidInvoices?, cash?: {balanceEgp, lowEgp?, asOf?},
 *    paymentDate?, approvedTaskId?, idempotencyKey? }`.
 * A raw bills CSV is accepted too. Anything else is answered with what is
 * missing, never with invented figures.
 */
export async function runPayTheBills(env: PayBillsEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  const input = briefInput(brief);
  if (!input) {
    return "محتاج فواتير الموردين المعتمدة: ابعت JSON فيه {\"bills\":[...]} أو CSV، ومعاهم رصيد الحساب في \"cash\":{\"balanceEgp\":...}. أنا مش هفترض الرصيد ولا هخترع مبلغ.";
  }
  const saved = await stagePaymentRun(env, tenantSlug, {
    bills: Array.isArray(input.bills) ? input.bills as Array<Record<string, unknown>> : undefined,
    billsCsv: typeof input.billsCsv === "string" ? input.billsCsv : undefined,
    knownPaidInvoices: Array.isArray(input.knownPaidInvoices) ? input.knownPaidInvoices as KnownPaidInvoice[] : undefined,
    cash: input.cash && typeof input.cash === "object" ? input.cash as CashInput : undefined,
    paymentDate: typeof input.paymentDate === "string" ? input.paymentDate : undefined,
    approvedTaskId: typeof input.approvedTaskId === "string" ? input.approvedTaskId : undefined,
    idempotencyKey: typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined,
    now,
  });
  if (!saved.run) {
    const reason = saved.detail === "no_bills"
      ? "مش لاقي فاتورة مقروءة في اللي بعته. ابعت فاتورة فيها على الأقل المورد أو رقم الفاتورة والمبلغ، وأنا مش هخترع الناقص."
      : saved.detail === "bills_not_approved"
        ? "مذكرة القيد لسه محتاجة اعتمادك الأول؛ اعتماد القيد مش اعتماد دفع."
        : "مقدرتش أجهز الدفعة: " + saved.detail;
    return reason;
  }
  const lines = [payRunSummaryEgyptianAr(saved.run)];
  if (saved.proposed) {
    lines.push("المستند: " + saved.documentId +
      (saved.runTaskId ? " · مهمة اعتماد الدفعة: " + saved.runTaskId : " · مهمة اعتماد الدفعة محتاجة متابعة.") +
      (saved.executionTaskId ? " · مهمة اعتماد التنفيذ: " + saved.executionTaskId : ""));
  }
  lines.push("اعتماد الدفعة مش تنفيذ، والتنفيذ منك إنت من البنك أو إنستاباي. ميزان ما بيدفعش.");
  return lines.join("\n");
}
