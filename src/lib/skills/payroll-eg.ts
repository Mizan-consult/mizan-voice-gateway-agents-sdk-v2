// ============================================================================
// Payroll Egypt (payroll-eg) — a staged Egyptian payroll run sheet
// ============================================================================
// Destination: src/lib/skills/payroll-eg.ts
//
// What it does: reads a run sheet (CSV or D1) plus timesheet shifts, validates
// every person, applies ONE supplied rate-table version, computes gross,
// statutory deductions and net in integer minor units (piastres), flags every
// anomaly it finds, and stages the run for approval. It never pays: paying is
// a second, separate approval through Mizan's R4 pay gate, outside this skill.
//
// Hard rules, enforced here and not only documented:
//   - Tenant isolation: tenant_slug comes from the signed session/context and
//     every SQL statement binds it. A request body can never override it, and
//     a malformed slug is refused before any query.
//   - No invented rate: there is no built-in tax bracket, no built-in social
//     insurance percentage, no built-in insurable-wage floor or ceiling. They
//     come from the supplied rate table version, or the figure is "غير متاح"
//     (NOT_AVAILABLE) and the line is not approvable. Missing is never zero.
//   - No assumed time: a shift with a clock-in and no clock-out has unknown
//     hours. It is flagged with the person and the date, and it adds nothing.
//   - Payroll is staged, never paid. There is no payment function in this
//     module; `paymentGate` only reports what the separate R4 gate requires.
//   - EGP carries its ISO code everywhere, and all calendar work is
//     Africa/Cairo. Speech is Egyptian dialect; documents are MSA.
//
// It has no runtime imports on purpose: it is a pure computation over D1 rows
// and caller-supplied inputs, so it runs unchanged in the Worker, under
// `node --test`, and in the skill's own test.

export const PAYROLL_SKILL_ID = "payroll-eg";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const PAY_GATE = "R4";
export const APPROVAL_GATE = "owner_approval";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
export const EMPLOYEE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const RUN_ID_PATTERN = /^pay-[a-f0-9]{16}$/u;
export const MAX_EMPLOYEES = 500;
export const RUN_STATES = ["pending_approval", "approved", "rejected"] as const;
export type PayrollRunState = (typeof RUN_STATES)[number];

const BP_ONE = 10_000;
// Upper bound for one money field: 10 billion EGP in piastres. Sums over the
// 500-person cap stay exact integers, and every percentage goes through BigInt.
const MAX_AMOUNT_MINOR = 1_000_000_000_000;

// ---------------------------------------------------------------------------
// Schema this module reads and writes (migration-045 in the integration patch)
// ---------------------------------------------------------------------------
// Every table carries tenant_slug in its primary key or in its own column, and
// every statement in this file filters or binds it. Money columns are integer
// piastres; dates are ISO YYYY-MM-DD in Africa/Cairo.
export const PAYROLL_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS payroll_rate_tables (
    tenant_slug TEXT NOT NULL,
    version TEXT NOT NULL,
    effective_from TEXT NOT NULL,
    effective_to TEXT,
    table_json TEXT NOT NULL,
    source_url TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (tenant_slug, version)
  )`,
  `CREATE TABLE IF NOT EXISTS payroll_employees (
    tenant_slug TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    name TEXT NOT NULL,
    monthly_salary_minor INTEGER,
    allowances_minor INTEGER NOT NULL DEFAULT 0,
    bonus_minor INTEGER NOT NULL DEFAULT 0,
    hourly_rate_minor INTEGER,
    insurable_wage_minor INTEGER,
    other_deductions_minor INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (tenant_slug, employee_id)
  )`,
  `CREATE TABLE IF NOT EXISTS payroll_shifts (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    work_date TEXT NOT NULL,
    clock_in TEXT,
    clock_out TEXT,
    break_minutes INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS payroll_runs (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    pay_date TEXT NOT NULL,
    rate_table_version TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
    state TEXT NOT NULL DEFAULT 'pending_approval'
      CHECK (state IN ('pending_approval','approved','rejected')),
    totals_json TEXT NOT NULL,
    run_json TEXT NOT NULL,
    created_by TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    decided_by TEXT,
    decided_at INTEGER,
    decision_note TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS payroll_run_lines (
    run_id TEXT NOT NULL,
    tenant_slug TEXT NOT NULL,
    employee_id TEXT NOT NULL,
    name TEXT NOT NULL,
    gross_minor INTEGER,
    employee_si_minor INTEGER,
    employer_si_minor INTEGER,
    tax_minor INTEGER,
    other_deductions_minor INTEGER,
    net_minor INTEGER,
    flags_json TEXT NOT NULL,
    PRIMARY KEY (run_id, employee_id)
  )`,
  `CREATE INDEX IF NOT EXISTS payroll_runs_tenant ON payroll_runs(tenant_slug, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS payroll_shifts_tenant ON payroll_shifts(tenant_slug, work_date, employee_id)`,
];

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface PayrollStatement {
  bind(...values: unknown[]): {
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    run(): Promise<{ meta?: { changes?: number } }>;
  };
}
export interface PayrollDb {
  prepare(sql: string): PayrollStatement;
}
export interface PayrollEnv {
  DB?: PayrollDb;
}

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------
export type FlagSeverity = "blocking" | "warning";
export interface PayrollFlag {
  id: string;
  severity: FlagSeverity;
  label: string;
  detail: string;
  employeeId?: string;
  date?: string;
}

export const FLAG_LABELS: Record<string, string> = {
  missing_clock_out: "حضور بدون انصراف",
  missing_clock_in: "انصراف بدون حضور",
  invalid_clock: "وقت غير مفهوم",
  invalid_shift: "وردية غير صالحة",
  break_too_long: "الراحة أطول من الوردية",
  duplicate_shift: "وردية مكررة",
  overlapping_shift: "ورديات متداخلة",
  outside_period: "وردية خارج فترة المرتبات",
  unknown_employee: "موظف غير موجود في الكشف",
  missing_employee_id: "كود الموظف ناقص",
  missing_name: "اسم الموظف ناقص",
  missing_salary: "الراتب الشهري ناقص",
  invalid_salary: "راتب غير صالح",
  duplicate_employee: "موظف مكرر في الكشف",
  missing_insurable_wage: "الأجر التأميني ناقص",
  hours_without_rate: "ساعات بدون أجر ساعة",
  no_shifts: "لا توجد ورديات",
  timesheet_missing: "كشف الورديات غير متاح",
  rate_table_missing: "جدول النسب غير متاح",
  rate_table_not_effective: "جدول النسب غير سارٍ في تاريخ الدفع",
  rate_table_version_mismatch: "نسخة جدول النسب لا تطابق المطلوب",
  tax_table_missing: "جدول ضريبة المرتبات غير متاح",
  tax_method_unsupported: "طريقة حساب الضريبة غير مدعومة",
  tax_out_of_range: "الدخل خارج شرائح جدول الضريبة",
  social_insurance_missing: "نسب التأمينات غير متاحة",
  deduction_rule_invalid: "قاعدة استقطاع غير صالحة",
  negative_net: "صافي سالب",
  empty_run: "الكشف فاضي",
  too_many_rows: "عدد الصفوف أكبر من الحد",
};

function makeFlag(id: string, severity: FlagSeverity, detail: string, employeeId?: string, date?: string): PayrollFlag {
  return {
    id, severity, label: FLAG_LABELS[id] ?? id, detail,
    ...(employeeId ? { employeeId } : {}),
    ...(date ? { date } : {}),
  };
}

// ---------------------------------------------------------------------------
// Money: EGP in (string or number), integer piastres out
// ---------------------------------------------------------------------------
export function normalizeDigits(value: string): string {
  return String(value ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

/**
 * Exact piastres from an EGP amount. Strings are the primary form ("12,345.67");
 * a number is read through its exact decimal string, never by multiplying a
 * float. Returns null for anything it cannot read exactly, for a non-EGP
 * currency marker, and for values beyond safe integer range.
 */
export function parseMoneyMinor(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return parseMoneyMinor(String(value));
  }
  if (typeof value !== "string") return null;
  let text = normalizeDigits(value)
    .replace(/\u066b/gu, ".")
    .replace(/\u066c/gu, ",")
    .trim();
  if (!text) return null;
  if (/(?:USD|EUR|GBP|SAR|AED|QAR|KWD|\$|\u20ac|\u00a3|دولار|يورو)/iu.test(text)) return null;
  let negative = false;
  if (/^\(.*\)$/u.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  text = text
    .replace(/(?:EGP|LE|ج\.?\s?م\.?|جنيه(?:\s+مصري)?)/giu, "")
    .replace(/[,\s_]/gu, "")
    .replace(/\u2212/gu, "-");
  if (text.startsWith("-")) {
    if (negative) return null;
    negative = true;
    text = text.slice(1);
  }
  const match = /^(\d{1,13})(?:\.(\d+))?$/u.exec(text);
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = match[2] ?? "";
  const kept = (fraction + "00").slice(0, 2);
  let minor = whole * 100 + Number(kept);
  const nextDigit = fraction.length > 2 ? Number(fraction[2]) : 0;
  if (nextDigit >= 5) minor += 1;
  if (!Number.isSafeInteger(minor) || minor > MAX_AMOUNT_MINOR) return null;
  return negative && minor !== 0 ? -minor : minor;
}

/** "1,234.50 جنيه مصري (EGP)" — the ISO code is always part of the amount. */
export function formatEgp(minor: number | null | undefined): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return NOT_AVAILABLE;
  const rounded = Math.round(minor);
  const sign = rounded < 0 ? "-" : "";
  const abs = Math.abs(rounded);
  const pounds = Math.floor(abs / 100);
  const piastres = abs % 100;
  const grouped = String(pounds).replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  return sign + grouped + (piastres ? "." + String(piastres).padStart(2, "0") : "") + " جنيه مصري (EGP)";
}

export function formatMinutes(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes)) return NOT_AVAILABLE;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours} ساعة${rest ? ` و${rest} دقيقة` : ""}`;
}

// Exact integer division, half away from zero. BigInt keeps the intermediate
// product exact even when amount × rate would leave the safe-integer range.
function divideHalfAway(numerator: bigint, denominator: bigint): number {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  let quotient = abs / denominator;
  if ((abs % denominator) * 2n >= denominator) quotient += 1n;
  const result = Number(negative ? -quotient : quotient);
  if (!Number.isSafeInteger(result)) throw new Error("amount_out_of_range");
  return result;
}

/** amount × rate in basis points (1100 = 11%), exact and half away from zero. */
export function mulBp(amountMinor: number, rateBp: number): number {
  if (!Number.isInteger(amountMinor) || !Number.isInteger(rateBp)) throw new Error("integer_minor_units_required");
  return divideHalfAway(BigInt(amountMinor) * BigInt(rateBp), BigInt(BP_ONE));
}

/** hourly rate × minutes, exact and half away from zero. */
export function minutesPayMinor(hourlyRateMinor: number, minutes: number): number {
  if (!Number.isInteger(hourlyRateMinor) || !Number.isInteger(minutes) || minutes < 0) throw new Error("integer_minor_units_required");
  return divideHalfAway(BigInt(hourlyRateMinor) * BigInt(minutes), 60n);
}

/** Plain exact EGP string for a piastres integer ("16700.00"), no grouping. */
export function egpStringFromMinor(minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(Math.round(minor));
  return sign + Math.floor(abs / 100) + "." + String(abs % 100).padStart(2, "0");
}

// ---------------------------------------------------------------------------
// Cairo calendar dates
// ---------------------------------------------------------------------------
export function cairoDate(now: Date): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    numberingSystem: "latn", calendar: "iso8601",
  }).formatToParts(now);
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

export interface PayrollPeriod { start: string; end: string; payDate: string }

function validatePeriod(period: PayrollPeriod | null | undefined): PayrollPeriod {
  if (!period || !isIsoDate(period.start) || !isIsoDate(period.end) || !isIsoDate(period.payDate)) throw new Error("invalid_period");
  if (period.start > period.end) throw new Error("invalid_period");
  return { start: period.start, end: period.end, payDate: period.payDate };
}

/** The current Cairo month, used only by the read-only preview when no period is given. */
export function cairoMonth(now: Date): PayrollPeriod {
  const today = cairoDate(now);
  const [year, month] = today.split("-").map(Number);
  const first = `${year}-${String(month).padStart(2, "0")}-01`;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const last = `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  return { start: first, end: last, payDate: last };
}

// ---------------------------------------------------------------------------
// Rate table: supplied, versioned, never built in
// ---------------------------------------------------------------------------
export interface TaxBandInput { upToEgp?: string | number | null; rateBp: number }
export interface TaxColumnInput { upToIncomeEgp?: string | number | null; bands: TaxBandInput[] }
export interface TaxConfigInput {
  method: "annualized_monthly";
  personalExemptionEgp?: string | number | null;
  roundIncomeDownToEgp?: string | number | null;
  columns: TaxColumnInput[];
}
export interface SocialInsuranceConfigInput {
  employeeRateBp: number;
  employerRateBp: number;
  base: "insurable_wage" | "gross";
  minInsurableEgp?: string | number | null;
  maxInsurableEgp?: string | number | null;
}
export interface EmployeeDeductionRuleInput {
  id: string;
  label: string;
  rateBp: number;
  base: "gross" | "insurable_wage";
}
export interface PayrollRateTable {
  version: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  sourceUrl?: string | null;
  tax?: TaxConfigInput | null;
  socialInsurance?: SocialInsuranceConfigInput | null;
  employeeDeductions?: EmployeeDeductionRuleInput[] | null;
}

interface TaxBand { upToMinor: number | null; rateBp: number }
interface TaxColumn { upToIncomeMinor: number | null; bands: TaxBand[] }
interface PreparedTax {
  method: "annualized_monthly";
  personalExemptionMinor: number;
  roundIncomeDownToMinor: number;
  columns: TaxColumn[];
}
interface PreparedSi {
  employeeRateBp: number;
  employerRateBp: number;
  base: "insurable_wage" | "gross";
  minInsurableMinor: number | null;
  maxInsurableMinor: number | null;
}
interface PreparedDeduction { id: string; label: string; rateBp: number; base: "gross" | "insurable_wage" }
interface PreparedTable {
  version: string;
  sourceUrl: string | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  tax: PreparedTax | null;
  socialInsurance: PreparedSi | null;
  employeeDeductions: PreparedDeduction[];
  problems: PayrollFlag[];
}

const validRate = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= BP_ONE;

function prepareRateTable(input: PayrollRateTable | null | undefined, requestedVersion: string | null | undefined): PreparedTable {
  const effectiveFrom = input && isIsoDate(input.effectiveFrom) ? input.effectiveFrom : null;
  const effectiveTo = input && input.effectiveTo != null && isIsoDate(input.effectiveTo) ? input.effectiveTo : null;
  const prepared: PreparedTable = {
    version: input?.version?.trim() || NOT_AVAILABLE,
    sourceUrl: input?.sourceUrl?.trim() || null,
    effectiveFrom,
    effectiveTo,
    tax: null, socialInsurance: null, employeeDeductions: [], problems: [],
  };
  if (!input) {
    prepared.problems.push(makeFlag("rate_table_missing", "blocking", "مفيش جدول نسب مرفوع لهذه النسخة؛ الضريبة والتأمينات والصافي تظهر «غير متاح»."));
    return prepared;
  }
  if (requestedVersion && input.version !== requestedVersion) {
    prepared.problems.push(makeFlag("rate_table_version_mismatch", "blocking",
      `النسخة المطلوبة ${requestedVersion} والمرفوعة ${input.version}.`));
  }
  if (!prepared.effectiveFrom) {
    prepared.problems.push(makeFlag("rate_table_missing", "blocking", "جدول النسب بدون تاريخ سريان صالح."));
  }

  if (!input.tax) {
    prepared.problems.push(makeFlag("tax_table_missing", "blocking", "جدول ضريبة المرتبات غير مرفوع."));
  } else if (input.tax.method !== "annualized_monthly") {
    prepared.problems.push(makeFlag("tax_method_unsupported", "blocking", `طريقة الحساب ${String(input.tax.method)} غير مدعومة.`));
  } else {
    const exemption = parseMoneyMinor(input.tax.personalExemptionEgp ?? null);
    const roundDown = input.tax.roundIncomeDownToEgp == null ? 1 : parseMoneyMinor(input.tax.roundIncomeDownToEgp);
    const columns: TaxColumn[] = [];
    let ok = exemption !== null && exemption >= 0 && roundDown !== null && roundDown >= 1;
    for (const column of input.tax.columns ?? []) {
      const upTo = column.upToIncomeEgp == null ? null : parseMoneyMinor(column.upToIncomeEgp);
      if (column.upToIncomeEgp != null && (upTo === null || upTo < 0)) { ok = false; break; }
      const bands: TaxBand[] = [];
      for (const band of column.bands ?? []) {
        const bandUpTo = band.upToEgp == null ? null : parseMoneyMinor(band.upToEgp);
        if (band.upToEgp != null && bandUpTo === null) { ok = false; break; }
        if (!validRate(band.rateBp)) { ok = false; break; }
        bands.push({ upToMinor: bandUpTo, rateBp: band.rateBp });
      }
      if (!ok || !bands.length) { ok = false; break; }
      columns.push({ upToIncomeMinor: upTo, bands });
    }
    if (!ok || !columns.length) {
      prepared.problems.push(makeFlag("tax_table_missing", "blocking", "جدول الضريبة غير مكتمل أو به قيم غير صالحة."));
    } else {
      prepared.tax = {
        method: "annualized_monthly",
        personalExemptionMinor: exemption!,
        roundIncomeDownToMinor: roundDown!,
        columns,
      };
    }
  }

  if (!input.socialInsurance) {
    prepared.problems.push(makeFlag("social_insurance_missing", "blocking", "نسب التأمينات غير مرفوعة."));
  } else {
    const si = input.socialInsurance;
    const min = si.minInsurableEgp == null ? null : parseMoneyMinor(si.minInsurableEgp);
    const max = si.maxInsurableEgp == null ? null : parseMoneyMinor(si.maxInsurableEgp);
    const limitsOk = (si.minInsurableEgp == null || min !== null) && (si.maxInsurableEgp == null || max !== null)
      && (min === null || max === null || min <= max);
    if (!validRate(si.employeeRateBp) || !validRate(si.employerRateBp) || !limitsOk
      || (si.base !== "insurable_wage" && si.base !== "gross")) {
      prepared.problems.push(makeFlag("social_insurance_missing", "blocking", "نسب أو حدود التأمينات غير صالحة."));
    } else {
      prepared.socialInsurance = {
        employeeRateBp: si.employeeRateBp,
        employerRateBp: si.employerRateBp,
        base: si.base,
        minInsurableMinor: min,
        maxInsurableMinor: max,
      };
    }
  }

  for (const rule of input.employeeDeductions ?? []) {
    if (!rule.id || !rule.label || !validRate(rule.rateBp) || (rule.base !== "gross" && rule.base !== "insurable_wage")) {
      prepared.problems.push(makeFlag("deduction_rule_invalid", "warning", `قاعدة استقطاع غير صالحة: ${rule.id || "بدون معرّف"}.`));
      continue;
    }
    prepared.employeeDeductions.push({ id: rule.id, label: rule.label, rateBp: rule.rateBp, base: rule.base });
  }
  return prepared;
}

// ---------------------------------------------------------------------------
// Tax on an annual taxable base, from the supplied columns only
// ---------------------------------------------------------------------------
export interface AnnualTaxResult { taxMinor: number; column: number }

export function annualTaxMinor(annualTaxableMinor: number, columns: TaxColumn[]): AnnualTaxResult | null {
  if (!Number.isSafeInteger(annualTaxableMinor) || annualTaxableMinor < 0 || !columns.length) return null;
  const index = columns.findIndex(column => column.upToIncomeMinor === null || annualTaxableMinor <= column.upToIncomeMinor);
  if (index < 0) return null;
  const column = columns[index];
  let remaining = annualTaxableMinor;
  let lower = 0;
  let tax = 0;
  for (const band of column.bands) {
    if (remaining <= 0) break;
    const ceiling = band.upToMinor === null ? null : band.upToMinor - lower;
    if (ceiling !== null && ceiling <= 0) { lower = band.upToMinor!; continue; }
    const slice = ceiling === null ? remaining : Math.min(remaining, ceiling);
    tax += mulBp(slice, band.rateBp);
    remaining -= slice;
    if (band.upToMinor !== null) lower = band.upToMinor;
  }
  // A table that ends before the income does not answer for it: no guess.
  if (remaining > 0) return null;
  return { taxMinor: tax, column: index + 1 };
}

export function monthlySalaryTaxMinor(monthlyTaxableMinor: number, tax: PreparedTax): number | null {
  if (!Number.isSafeInteger(monthlyTaxableMinor)) return null;
  if (monthlyTaxableMinor <= 0) return 0;
  const annual = monthlyTaxableMinor * 12;
  if (!Number.isSafeInteger(annual)) return null;
  let taxable = annual - tax.personalExemptionMinor;
  if (taxable < 0) taxable = 0;
  taxable = Math.floor(taxable / tax.roundIncomeDownToMinor) * tax.roundIncomeDownToMinor;
  const result = annualTaxMinor(taxable, tax.columns);
  return result ? divideHalfAway(BigInt(result.taxMinor), 12n) : null;
}

// ---------------------------------------------------------------------------
// Run sheet and timesheet inputs
// ---------------------------------------------------------------------------
export interface RunSheetPerson {
  employeeId: string;
  name: string;
  monthlySalary?: string | number | null;
  allowances?: string | number | null;
  bonus?: string | number | null;
  hourlyRate?: string | number | null;
  insurableWage?: string | number | null;
  otherDeductions?: string | number | null;
}
export interface TimesheetShiftInput {
  employeeId: string;
  date: string;
  clockIn?: string | null;
  clockOut?: string | null;
  breakMinutes?: string | number | null;
}

// ---------------------------------------------------------------------------
// CSV: tolerant headers (Arabic or English), strict values
// ---------------------------------------------------------------------------
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const source = String(text ?? "").replace(/^\uFEFF/u, "");
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') { field += '"'; index++; }
        else quoted = false;
      } else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (char !== "\r") field += char;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(entry => entry.some(cell => cell.trim() !== ""));
}

function normalizeHeader(value: string): string {
  return String(value ?? "")
    .replace(/[\u0640\u064b-\u065f\u0670]/gu, "")
    .replace(/[أإآ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, "_");
}

const COLUMN_ALIASES: Record<string, string[]> = {
  employee_id: ["employee_id", "employee", "emp_id", "id", "code", "كود_الموظف", "رقم_الموظف", "كود", "الرقم"],
  name: ["name", "employee_name", "الاسم", "اسم_الموظف", "الموظف"],
  monthly_salary: ["monthly_salary", "salary", "basic", "basic_salary", "monthly", "الراتب", "المرتب", "الاساسي", "الراتب_الاساسي"],
  allowances: ["allowances", "allowance", "بدلات", "البدلات", "بدل"],
  bonus: ["bonus", "incentive", "مكافاه", "الحوافز", "حافز"],
  hourly_rate: ["hourly_rate", "rate", "اجر_الساعه", "سعر_الساعه"],
  insurable_wage: ["insurable_wage", "social_wage", "الاجر_التاميني", "اجر_الاشتراك", "اجر_التامين"],
  other_deductions: ["other_deductions", "deductions", "خصومات", "خصومات_اخرى", "استقطاعات"],
  date: ["date", "work_date", "day", "التاريخ", "اليوم"],
  clock_in: ["clock_in", "in", "check_in", "الحضور", "حضور", "دخول"],
  clock_out: ["clock_out", "out", "check_out", "الانصراف", "انصراف", "خروج"],
  break_minutes: ["break_minutes", "break", "راحه", "دقائق_الراحه", "الراحه"],
};

function headerIndex(headers: string[], field: string): number {
  const aliases = COLUMN_ALIASES[field] ?? [];
  return headers.findIndex(header => aliases.includes(normalizeHeader(header)));
}

function rowValue(cells: string[], index: number): string | null {
  if (index < 0 || index >= cells.length) return null;
  const value = cells[index].trim();
  return value === "" ? null : value;
}

export function detectCsvKind(csv: string): "people" | "timesheet" | "unknown" {
  const rows = parseCsv(csv);
  if (rows.length < 2) return "unknown";
  const headers = rows[0];
  const hasDate = headerIndex(headers, "date") >= 0;
  const hasClock = headerIndex(headers, "clock_in") >= 0 || headerIndex(headers, "clock_out") >= 0;
  const hasEmployee = headerIndex(headers, "employee_id") >= 0;
  const hasPay = headerIndex(headers, "monthly_salary") >= 0 || headerIndex(headers, "name") >= 0;
  if (hasEmployee && hasDate && hasClock) return "timesheet";
  if (hasEmployee && hasPay) return "people";
  return "unknown";
}

export function parsePeopleCsv(csv: string): RunSheetPerson[] {
  const rows = parseCsv(csv);
  if (!rows.length) return [];
  const headers = rows[0];
  const at = (field: string) => headerIndex(headers, field);
  const idAt = at("employee_id");
  if (idAt < 0) throw new Error("run_sheet_missing_employee_column");
  const nameAt = at("name");
  const salaryAt = at("monthly_salary");
  const allowancesAt = at("allowances");
  const bonusAt = at("bonus");
  const hourlyAt = at("hourly_rate");
  const insurableAt = at("insurable_wage");
  const deductionsAt = at("other_deductions");
  return rows.slice(1).map(cells => ({
    employeeId: rowValue(cells, idAt) ?? "",
    name: rowValue(cells, nameAt) ?? "",
    monthlySalary: rowValue(cells, salaryAt),
    allowances: rowValue(cells, allowancesAt),
    bonus: rowValue(cells, bonusAt),
    hourlyRate: rowValue(cells, hourlyAt),
    insurableWage: rowValue(cells, insurableAt),
    otherDeductions: rowValue(cells, deductionsAt),
  }));
}

export function parseShiftsCsv(csv: string): TimesheetShiftInput[] {
  const rows = parseCsv(csv);
  if (!rows.length) return [];
  const headers = rows[0];
  const at = (field: string) => headerIndex(headers, field);
  const idAt = at("employee_id");
  const dateAt = at("date");
  if (idAt < 0 || dateAt < 0) throw new Error("timesheet_missing_columns");
  const inAt = at("clock_in");
  const outAt = at("clock_out");
  const breakAt = at("break_minutes");
  return rows.slice(1).map(cells => ({
    employeeId: rowValue(cells, idAt) ?? "",
    date: rowValue(cells, dateAt) ?? "",
    clockIn: rowValue(cells, inAt),
    clockOut: rowValue(cells, outAt),
    breakMinutes: rowValue(cells, breakAt),
  }));
}

// ---------------------------------------------------------------------------
// Clocks
// ---------------------------------------------------------------------------
export function parseClockMinutes(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const match = /^(\d{1,2}):(\d{2})$/u.exec(normalizeDigits(String(value)).trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function parseBreakMinutes(value: unknown): number | "invalid" {
  if (value === null || value === undefined || value === "") return 0;
  const text = normalizeDigits(String(value)).trim();
  if (!/^\d{1,4}$/u.test(text)) return "invalid";
  return Number(text);
}

// ---------------------------------------------------------------------------
// The computed run
// ---------------------------------------------------------------------------
export interface PayrollLine {
  employeeId: string;
  name: string;
  payType: "monthly" | "hourly";
  grossMinor: number | null;
  insurableWageMinor: number | null;
  employeeSiMinor: number | null;
  employerSiMinor: number | null;
  taxMinor: number | null;
  ruleDeductionsMinor: number;
  otherDeductionsMinor: number;
  netMinor: number | null;
  hoursMinutes: number;
  hoursUnknownShifts: number;
  flags: PayrollFlag[];
  readyForApproval: boolean;
}

export interface PayrollTotals {
  employees: number;
  readyForApproval: number;
  grossMinor: number;
  employeeSiMinor: number;
  employerSiMinor: number;
  taxMinor: number;
  otherDeductionsMinor: number;
  netMinor: number;
  unavailableNetCount: number;
  cashNeededMinor: number | null;
}

export interface PayrollRun {
  runId: string;
  tenantSlug: string;
  period: PayrollPeriod;
  rateTableVersion: string;
  rateTableSource: string | null;
  currency: typeof CURRENCY;
  timezone: typeof TIME_ZONE;
  state: "preview" | PayrollRunState;
  lines: PayrollLine[];
  flags: PayrollFlag[];
  totals: PayrollTotals;
  approvable: boolean;
  staged: boolean;
  replayed: boolean;
  approval: {
    firstGate: typeof APPROVAL_GATE;
    secondGate: typeof PAY_GATE;
    paid: false;
    note: string;
  };
}

export interface ComputePayrollInput {
  tenantSlug: string;
  period: PayrollPeriod;
  rateTable?: PayrollRateTable | null;
  rateTableVersion?: string | null;
  people: RunSheetPerson[];
  shifts?: TimesheetShiftInput[] | null;
}

function contentId(parts: string[]): string {
  const text = parts.join("\u0000");
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 2246822519);
  }
  const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0");
  return hex(first) + hex(second);
}

interface ShiftSummary {
  minutes: number;
  unknown: number;
  flags: PayrollFlag[];
}

function summarizeShifts(employeeId: string, period: PayrollPeriod, shifts: TimesheetShiftInput[]): ShiftSummary {
  const summary: ShiftSummary = { minutes: 0, unknown: 0, flags: [] };
  const seen = new Set<string>();
  const accepted: Array<{ date: string; start: number; end: number }> = [];
  for (const shift of shifts) {
    const date = String(shift.date ?? "").trim();
    if (!isIsoDate(date)) {
      summary.flags.push(makeFlag("invalid_shift", "warning", "وردية بتاريخ غير مفهوم.", employeeId, date || undefined));
      continue;
    }
    if (date < period.start || date > period.end) {
      summary.flags.push(makeFlag("outside_period", "warning", `الوردية يوم ${date} خارج فترة المرتبات ${period.start}..${period.end} ولم تُحسب.`, employeeId, date));
      continue;
    }
    const start = parseClockMinutes(shift.clockIn);
    const end = parseClockMinutes(shift.clockOut);
    const hasIn = shift.clockIn !== null && shift.clockIn !== undefined && String(shift.clockIn).trim() !== "";
    const hasOut = shift.clockOut !== null && shift.clockOut !== undefined && String(shift.clockOut).trim() !== "";
    if (hasIn && !hasOut) {
      summary.unknown++;
      summary.flags.push(makeFlag("missing_clock_out", "blocking",
        "حضور بدون انصراف: الساعات غير معروفة ولم تُفترض.", employeeId, date));
      continue;
    }
    if (!hasIn && hasOut) {
      summary.unknown++;
      summary.flags.push(makeFlag("missing_clock_in", "blocking",
        "انصراف بدون حضور: الساعات غير معروفة ولم تُفترض.", employeeId, date));
      continue;
    }
    if (!hasIn && !hasOut) {
      summary.flags.push(makeFlag("invalid_shift", "warning", "وردية بدون أوقات حضور أو انصراف.", employeeId, date));
      continue;
    }
    if (start === null || end === null) {
      summary.unknown++;
      summary.flags.push(makeFlag("invalid_clock", "blocking", "وقت الحضور أو الانصراف غير مفهوم (HH:MM).", employeeId, date));
      continue;
    }
    if (end <= start) {
      summary.unknown++;
      summary.flags.push(makeFlag("invalid_shift", "blocking",
        "وقت الانصراف ليس بعد الحضور؛ لا تُفترض وردية ليلية وتحتاج تصحيحًا.", employeeId, date));
      continue;
    }
    const breakMinutes = parseBreakMinutes(shift.breakMinutes);
    if (breakMinutes === "invalid") {
      summary.unknown++;
      summary.flags.push(makeFlag("invalid_shift", "blocking", "دقائق الراحة غير مفهومة.", employeeId, date));
      continue;
    }
    const duration = end - start;
    if (breakMinutes >= duration) {
      summary.unknown++;
      summary.flags.push(makeFlag("break_too_long", "blocking", "الراحة أطول من الوردية أو مساوية لها.", employeeId, date));
      continue;
    }
    const key = `${date}|${start}|${end}|${breakMinutes}`;
    if (seen.has(key)) {
      summary.flags.push(makeFlag("duplicate_shift", "warning", "وردية مكررة؛ حُسبت مرة واحدة.", employeeId, date));
      continue;
    }
    seen.add(key);
    const overlap = accepted.find(entry => entry.date === date && start < entry.end && end > entry.start);
    if (overlap) {
      summary.flags.push(makeFlag("overlapping_shift", "warning", "وردية متداخلة مع وردية أخرى لنفس الشخص؛ لم تُحسب.", employeeId, date));
      continue;
    }
    accepted.push({ date, start, end });
    summary.minutes += duration - breakMinutes;
  }
  return summary;
}

function parseOptionalMinor(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  return parseMoneyMinor(value);
}

export function computePayrollRun(input: ComputePayrollInput): PayrollRun {
  const tenantSlug = String(input.tenantSlug ?? "");
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const period = validatePeriod(input.period);
  if ((input.people ?? []).length > MAX_EMPLOYEES) throw new Error("too_many_employees");

  const table = prepareRateTable(input.rateTable, input.rateTableVersion);
  const runFlags: PayrollFlag[] = [...table.problems];
  if (input.rateTable && table.effectiveFrom && period.payDate < table.effectiveFrom) {
    runFlags.push(makeFlag("rate_table_not_effective", "blocking",
      `نسخة النسب ${table.version} سارية من ${table.effectiveFrom} وتاريخ الدفع ${period.payDate} قبلها.`));
  }
  if (input.rateTable && table.effectiveTo && period.payDate > table.effectiveTo) {
    runFlags.push(makeFlag("rate_table_not_effective", "blocking",
      `نسخة النسب ${table.version} انتهت في ${table.effectiveTo} وتاريخ الدفع ${period.payDate} بعدها.`));
  }

  const shifts = input.shifts ?? [];
  const shiftsByEmployee = new Map<string, TimesheetShiftInput[]>();
  for (const shift of shifts) {
    const id = String(shift.employeeId ?? "").trim();
    const list = shiftsByEmployee.get(id) ?? [];
    list.push(shift);
    shiftsByEmployee.set(id, list);
  }
  const rosterIds = new Set((input.people ?? []).map(person => String(person.employeeId ?? "").trim()));
  for (const [id, list] of shiftsByEmployee) {
    if (!id || rosterIds.has(id)) continue;
    runFlags.push(makeFlag("unknown_employee", "blocking",
      `${list.length} وردية لكود ${id || "بدون كود"} غير موجود في كشف المرتبات.`, id || undefined, list[0]?.date));
  }
  const hasHourly = (input.people ?? []).some(person => parseOptionalMinor(person.hourlyRate) !== null);
  if (hasHourly && !shifts.length) {
    runFlags.push(makeFlag("timesheet_missing", "blocking", "في موظفين بالأجر بالساعة ومفيش ورديات مرفوعة؛ الساعات ستكون صفرًا بدون دليل."));
  }
  if (!(input.people ?? []).length) {
    runFlags.push(makeFlag("empty_run", "blocking", "كشف المرتبات فاضي."));
  }

  const lines: PayrollLine[] = [];
  const lineByEmployee = new Map<string, PayrollLine>();
  (input.people ?? []).forEach((person, index) => {
    const rawId = String(person.employeeId ?? "").trim();
    const employeeId = rawId || `row-${index + 2}`;
    const flags: PayrollFlag[] = [];
    if (!rawId) flags.push(makeFlag("missing_employee_id", "blocking", `صف ${index + 2} بدون كود موظف.`, employeeId));
    else if (!EMPLOYEE_ID_PATTERN.test(rawId)) flags.push(makeFlag("missing_employee_id", "blocking", "كود الموظف غير صالح.", employeeId));
    if (!String(person.name ?? "").trim()) flags.push(makeFlag("missing_name", "warning", "اسم الموظف ناقص؛ استُخدم الكود.", employeeId));

    const duplicate = lineByEmployee.get(employeeId);
    if (duplicate) {
      duplicate.flags.push(makeFlag("duplicate_employee", "blocking",
        `كود ${employeeId} مكرر في الكشف (صف ${index + 2})؛ لم تُجمع رواتبه مرتين.`, employeeId));
      duplicate.readyForApproval = false;
      return;
    }

    const salary = parseOptionalMinor(person.monthlySalary);
    const hourly = parseOptionalMinor(person.hourlyRate);
    const allowances = parseOptionalMinor(person.allowances) ?? 0;
    const bonus = parseOptionalMinor(person.bonus) ?? 0;
    const otherDeductions = parseOptionalMinor(person.otherDeductions) ?? 0;
    const insurableInput = parseOptionalMinor(person.insurableWage);

    if (person.monthlySalary !== null && person.monthlySalary !== undefined && person.monthlySalary !== "" && salary === null) {
      flags.push(makeFlag("invalid_salary", "blocking", "الراتب الشهري غير مفهوم.", employeeId));
    }
    if (salary !== null && salary < 0) flags.push(makeFlag("invalid_salary", "blocking", "الراتب الشهري سالب.", employeeId));
    if (salary === null && hourly === null) {
      flags.push(makeFlag("missing_salary", "blocking", "لا راتب شهري ولا أجر ساعة؛ الإجمالي غير متاح.", employeeId));
    }

    const shiftSummary = summarizeShifts(employeeId, period, shiftsByEmployee.get(employeeId) ?? []);
    flags.push(...shiftSummary.flags);

    const payType: "monthly" | "hourly" = salary !== null ? "monthly" : "hourly";
    if (payType === "monthly" && hourly !== null) {
      flags.push(makeFlag("hours_without_rate", "warning", "الموظف براتب شهري وأجر ساعة معًا؛ الساعات للعرض فقط ولم تُضف للإجمالي.", employeeId));
    }
    if (payType === "hourly" && shiftSummary.minutes > 0 && hourly === null) {
      flags.push(makeFlag("hours_without_rate", "blocking", "ساعات مسجلة بدون أجر ساعة؛ الأجر غير متاح.", employeeId));
    }
    if (payType === "hourly" && !shiftsByEmployee.has(employeeId)) {
      flags.push(makeFlag("no_shifts", "warning", "لا توجد ورديات لهذا الموظف؛ أجر الساعات صفر.", employeeId));
    }

    let gross: number | null = null;
    if (payType === "monthly") gross = salary! + allowances + bonus;
    else if (hourly !== null && shiftSummary.unknown === 0) gross = allowances + bonus + minutesPayMinor(hourly, shiftSummary.minutes);

    let insurable: number | null = insurableInput;
    const si = table.socialInsurance;
    if (si) {
      let base: number | null = null;
      if (si.base === "gross") base = gross;
      else if (insurable !== null) base = insurable;
      else flags.push(makeFlag("missing_insurable_wage", "blocking", "الأجر التأميني مطلوب لحساب التأمينات ولم يُذكر.", employeeId));
      if (base !== null) {
        if (si.minInsurableMinor !== null) base = Math.max(base, si.minInsurableMinor);
        if (si.maxInsurableMinor !== null) base = Math.min(base, si.maxInsurableMinor);
        insurable = base;
      }
    }

    const employeeSi = si && insurable !== null ? mulBp(insurable, si.employeeRateBp) : null;
    const employerSi = si && insurable !== null ? mulBp(insurable, si.employerRateBp) : null;

    const runHas = (id: string) => runFlags.some(flag => flag.id === id);
    let tax: number | null = null;
    if (!table.tax) {
      if (!runHas("tax_table_missing")) {
        flags.push(makeFlag("tax_table_missing", "blocking", "جدول الضريبة غير متاح؛ الضريبة والصافي «غير متاح».", employeeId));
      }
    } else if (gross !== null && employeeSi !== null) {
      tax = monthlySalaryTaxMinor(Math.max(0, gross - employeeSi), table.tax);
      if (tax === null) flags.push(makeFlag("tax_out_of_range", "blocking",
        "الدخل التقديري خارج شرائح الجدول المرفوع؛ لم تُخترع ضريبة.", employeeId));
    } else if (!si && !runHas("social_insurance_missing")) {
      flags.push(makeFlag("social_insurance_missing", "blocking", "لا يمكن حساب الضريبة قبل التأمينات؛ الصافي «غير متاح».", employeeId));
    }

    let ruleDeductions = 0;
    let rulesKnown = true;
    for (const rule of table.employeeDeductions) {
      const base = rule.base === "gross" ? gross : insurable;
      if (base === null) { rulesKnown = false; continue; }
      ruleDeductions += mulBp(base, rule.rateBp);
    }

    const blocking = [...runFlags, ...flags].some(flag => flag.severity === "blocking");
    let net: number | null = null;
    if (!blocking && gross !== null && employeeSi !== null && tax !== null && rulesKnown) {
      net = gross - employeeSi - tax - ruleDeductions - otherDeductions;
    }
    if (net !== null && net < 0) {
      flags.push(makeFlag("negative_net", "warning", "الصافي سالب؛ راجع الخصومات قبل الاعتماد.", employeeId));
    }

    const line: PayrollLine = {
      employeeId, name: String(person.name ?? "").trim() || employeeId, payType,
      grossMinor: gross, insurableWageMinor: insurable,
      employeeSiMinor: employeeSi, employerSiMinor: employerSi, taxMinor: tax,
      ruleDeductionsMinor: ruleDeductions, otherDeductionsMinor: otherDeductions,
      netMinor: net, hoursMinutes: shiftSummary.minutes, hoursUnknownShifts: shiftSummary.unknown,
      flags, readyForApproval: ![...runFlags, ...flags].some(flag => flag.severity === "blocking"),
    };
    lines.push(line);
    lineByEmployee.set(employeeId, line);
  });

  lines.sort((a, b) => a.employeeId.localeCompare(b.employeeId));
  const known = (values: Array<number | null>) => values.reduce<number>((total, value) => total + (value ?? 0), 0);
  const allKnown = (values: Array<number | null>) => values.every(value => value !== null);
  const totals: PayrollTotals = {
    employees: lines.length,
    readyForApproval: lines.filter(line => line.readyForApproval).length,
    grossMinor: known(lines.map(line => line.grossMinor)),
    employeeSiMinor: known(lines.map(line => line.employeeSiMinor)),
    employerSiMinor: known(lines.map(line => line.employerSiMinor)),
    taxMinor: known(lines.map(line => line.taxMinor)),
    otherDeductionsMinor: known(lines.map(line => line.otherDeductionsMinor + line.ruleDeductionsMinor)),
    netMinor: known(lines.map(line => line.netMinor)),
    unavailableNetCount: lines.filter(line => line.netMinor === null).length,
    cashNeededMinor: allKnown(lines.map(line => line.grossMinor)) && allKnown(lines.map(line => line.employerSiMinor))
      ? known(lines.map(line => line.grossMinor)) + known(lines.map(line => line.employerSiMinor))
      : null,
  };
  const runId = "pay-" + contentId([
    tenantSlug, period.start, period.end, period.payDate, table.version,
    ...lines.map(line => [line.employeeId, line.grossMinor, line.employeeSiMinor, line.taxMinor, line.netMinor].join(":")),
  ]);
  return {
    runId, tenantSlug, period,
    rateTableVersion: table.version,
    rateTableSource: table.sourceUrl,
    currency: CURRENCY, timezone: TIME_ZONE,
    state: "preview", lines, flags: runFlags, totals,
    approvable: lines.length > 0 && !runFlags.some(flag => flag.severity === "blocking") && lines.every(line => line.readyForApproval),
    staged: false, replayed: false,
    approval: {
      firstGate: APPROVAL_GATE, secondGate: PAY_GATE, paid: false,
      note: "اعتماد الكشف حاجة، والدفع حاجة تانية منفصلة عبر بوابة R4؛ المهارة لا تنفذ دفعًا.",
    },
  };
}

// ---------------------------------------------------------------------------
// Staging and the two approvals
// ---------------------------------------------------------------------------
export interface StagePayrollInput {
  period: PayrollPeriod;
  rateTable?: PayrollRateTable | null;
  rateTableVersion?: string | null;
  people?: RunSheetPerson[] | null;
  shifts?: TimesheetShiftInput[] | null;
  peopleCsv?: string | null;
  timesheetCsv?: string | null;
  createdBy?: string | null;
  now?: Date | string | null;
}

export interface PayrollStageResult extends PayrollRun {
  saved: boolean;
  detail: string;
}

function epochSeconds(value: Date | string | null | undefined): number {
  if (!value) return Math.floor(Date.now() / 1000);
  const date = typeof value === "string" ? new Date(value) : value;
  return Number.isFinite(date.getTime()) ? Math.floor(date.getTime() / 1000) : Math.floor(Date.now() / 1000);
}

/**
 * Computes the run and writes it, its lines and its approval state to D1.
 * This is the FIRST approval gate's staging step: state starts at
 * `pending_approval`. It never pays and never marks a run paid.
 */
export async function stagePayrollRun(env: PayrollEnv, tenantSlug: string, input: StagePayrollInput): Promise<PayrollStageResult> {
  if (!TENANT_SLUG_PATTERN.test(String(tenantSlug ?? ""))) throw new Error("invalid_tenant_slug");
  const period = validatePeriod(input.period);
  const people = input.people?.length ? input.people : input.peopleCsv ? parsePeopleCsv(input.peopleCsv) : [];
  const shifts = input.shifts?.length ? input.shifts : input.timesheetCsv ? parseShiftsCsv(input.timesheetCsv) : [];
  let rateTable = input.rateTable ?? null;
  if (!rateTable && input.rateTableVersion && env.DB) {
    rateTable = await loadRateTable(env.DB, tenantSlug, input.rateTableVersion, period.payDate);
  }
  const run = computePayrollRun({ tenantSlug, period, rateTable, rateTableVersion: input.rateTableVersion, people, shifts });
  if (!env.DB) return { ...run, saved: false, detail: "D1 غير متاح؛ لم يُحفظ الكشف." };
  const createdAt = epochSeconds(input.now);
  const inserted = await env.DB.prepare(`INSERT OR IGNORE INTO payroll_runs
    (id,tenant_slug,period_start,period_end,pay_date,rate_table_version,currency,state,totals_json,run_json,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(run.runId, tenantSlug, run.period.start, run.period.end, run.period.payDate, run.rateTableVersion,
      CURRENCY, "pending_approval", JSON.stringify(run.totals), JSON.stringify({ ...run, lines: run.lines }),
      input.createdBy ? String(input.createdBy).slice(0, 120) : null, createdAt)
    .run();
  for (const line of run.lines) {
    await env.DB.prepare(`INSERT OR IGNORE INTO payroll_run_lines
      (run_id,tenant_slug,employee_id,name,gross_minor,employee_si_minor,employer_si_minor,tax_minor,other_deductions_minor,net_minor,flags_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(run.runId, tenantSlug, line.employeeId, line.name, line.grossMinor, line.employeeSiMinor,
        line.employerSiMinor, line.taxMinor, line.otherDeductionsMinor + line.ruleDeductionsMinor,
        line.netMinor, JSON.stringify(line.flags))
      .run();
  }
  const saved = await env.DB.prepare(`SELECT id,tenant_slug,state,created_at FROM payroll_runs WHERE id=? AND tenant_slug=?`)
    .bind(run.runId, tenantSlug).first<{ id: string; tenant_slug: string; state: PayrollRunState; created_at: number }>();
  if (!saved || saved.tenant_slug !== tenantSlug) {
    return { ...run, saved: false, detail: "لم يُعثر على الكشف بعد الحفظ؛ لا يُعلن نجاح." };
  }
  return {
    ...run, state: saved.state, staged: true, saved: true, replayed: (inserted.meta?.changes ?? 0) === 0,
    detail: (inserted.meta?.changes ?? 0) === 0 ? "الكشف محفوظ بالفعل بنفس المحتوى." : "الكشف محفوظ بانتظار اعتماد المالك (البوابة الأولى).",
  };
}

export interface PayrollDecisionResult {
  ok: boolean;
  code: "ok" | "invalid_tenant" | "invalid_run_id" | "invalid_actor" | "invalid_decision" | "not_found" | "conflict" | "not_verified";
  detail: string;
  state: PayrollRunState | null;
  decidedBy: string | null;
  payGate: ReturnType<typeof paymentGate> | null;
}

/**
 * The FIRST approval: the owner approves or rejects one staged run. The second
 * approval is paying, which is the separate R4 gate and is never performed
 * here. Any `pay` request is refused by name.
 */
export async function decidePayrollRun(
  env: PayrollEnv, tenantSlug: string, runId: string, actor: string, decision: "approve" | "reject", note?: string | null,
): Promise<PayrollDecisionResult> {
  const fail = (code: PayrollDecisionResult["code"], detail: string): PayrollDecisionResult =>
    ({ ok: false, code, detail, state: null, decidedBy: null, payGate: null });
  if (!TENANT_SLUG_PATTERN.test(String(tenantSlug ?? ""))) return fail("invalid_tenant", "اسم المنشأة غير صالح.");
  if (!RUN_ID_PATTERN.test(String(runId ?? ""))) return fail("invalid_run_id", "معرّف الكشف غير صالح.");
  if (typeof actor !== "string" || !actor.trim() || actor.trim().length > 120) return fail("invalid_actor", "المستخدم المعتمد مطلوب.");
  if (decision !== "approve" && decision !== "reject") {
    return fail("invalid_decision", "الدفع مش من المهارة: ده اعتماد تانٍ منفصل عبر بوابة R4.");
  }
  if (!env.DB) return fail("not_found", "D1 غير متاح.");
  const current = await env.DB.prepare(`SELECT state,period_start,period_end,pay_date,rate_table_version,run_json
    FROM payroll_runs WHERE id=? AND tenant_slug=?`)
    .bind(runId, tenantSlug).first<{
      state: PayrollRunState;
      period_start: string;
      period_end: string;
      pay_date: string;
      rate_table_version: string;
      run_json: string;
    }>();
  if (!current) return fail("not_found", "مفيش كشف بهذا المعرّف لهذه المنشأة.");
  if (current.state !== "pending_approval") return fail("conflict", `حالة الكشف ${current.state} وليست بانتظار الاعتماد.`);
  if (decision === "approve") {
    let stored: Partial<PayrollRun>;
    try {
      stored = JSON.parse(current.run_json) as Partial<PayrollRun>;
    } catch {
      return fail("conflict", "محتوى الكشف المحفوظ غير صالح للاعتماد.");
    }
    const flags = Array.isArray(stored.flags) ? stored.flags : [];
    const lines = Array.isArray(stored.lines) ? stored.lines : [];
    const consistent = stored.runId === runId
      && stored.tenantSlug === tenantSlug
      && stored.rateTableVersion === current.rate_table_version
      && stored.period?.start === current.period_start
      && stored.period?.end === current.period_end
      && stored.period?.payDate === current.pay_date
      && stored.approvable === true
      && lines.length > 0
      && !flags.some(flag => flag?.severity === "blocking")
      && lines.every(line => {
        if (!line || line.readyForApproval !== true || !Array.isArray(line.flags) || line.flags.some(flag => flag?.severity === "blocking")) return false;
        if (typeof line.netMinor !== "number" || !Number.isFinite(line.netMinor)) return false;
        const values = [line.grossMinor, line.employeeSiMinor, line.taxMinor, line.ruleDeductionsMinor, line.otherDeductionsMinor];
        if (values.some(value => typeof value !== "number" || !Number.isFinite(value))) return false;
        return line.grossMinor! - line.employeeSiMinor! - line.taxMinor! - line.ruleDeductionsMinor! - line.otherDeductionsMinor! === line.netMinor;
      })
      && stored.totals?.employees === lines.length
      && stored.totals?.readyForApproval === lines.length
      && stored.totals?.unavailableNetCount === 0;
    if (!consistent) return fail("conflict", "الكشف فيه بيانات ناقصة أو مانع حساب؛ مينفعش يتعتمد.");
  }
  const nextState: PayrollRunState = decision === "approve" ? "approved" : "rejected";
  const changed = await env.DB.prepare(`UPDATE payroll_runs SET state=?,decided_by=?,decided_at=?,decision_note=?
    WHERE id=? AND tenant_slug=? AND state='pending_approval' AND run_json=?`)
    .bind(nextState, actor.trim(), Math.floor(Date.now() / 1000),
      note ? String(note).slice(0, 500) : null, runId, tenantSlug, current.run_json)
    .run();
  if ((changed.meta?.changes ?? 0) < 1) {
    return fail("conflict", "الكشف اتغيّر قبل اعتماد القرار؛ أعد القراءة وحاول تاني.");
  }
  const saved = await env.DB.prepare(`SELECT state,decided_by FROM payroll_runs WHERE id=? AND tenant_slug=?`)
    .bind(runId, tenantSlug).first<{ state: PayrollRunState; decided_by: string | null }>();
  if (!saved || saved.state !== nextState || saved.decided_by !== actor.trim()) {
    return { ok: false, code: "not_verified", detail: "لم يُتحقق من تغيير الحالة بعد القراءة؛ لا يُعلن نجاح.", state: saved?.state ?? null, decidedBy: saved?.decided_by ?? null, payGate: null };
  }
  return {
    ok: true, code: "ok",
    detail: decision === "approve" ? "الكشف معتمد. الدفع يحتاج اعتمادًا ثانيًا منفصلًا عبر بوابة R4." : "الكشف مرفوض.",
    state: saved.state, decidedBy: saved.decided_by,
    payGate: decision === "approve" ? paymentGate(saved.state) : null,
  };
}

/**
 * What the SEPARATE pay step requires. This module cannot pay, and this
 * function changes nothing: it only reports the R4 gate's state.
 */
export function paymentGate(state: PayrollRunState | "preview" | null): {
  gate: typeof PAY_GATE;
  separateApprovalRequired: true;
  performedByThisSkill: false;
  ready: boolean;
  note: string;
} {
  return {
    gate: PAY_GATE,
    separateApprovalRequired: true,
    performedByThisSkill: false,
    ready: state === "approved",
    note: state === "approved"
      ? "الكشف معتمد. الدفع خطوة منفصلة بموافقة ثانية عبر بوابة R4؛ المهارة لا تدفع."
      : "الدفع مقفول لحد ما يُعتمد الكشف أولًا، وبعدها موافقة R4 منفصلة.",
  };
}

export interface PayrollRunStatus {
  found: boolean;
  tenantSlug: string;
  runId: string;
  state: PayrollRunState | null;
  rateTableVersion: string | null;
  totals: PayrollTotals | null;
  payGate: ReturnType<typeof paymentGate>;
}

/** One staged run, read back tenant-scoped. It never changes anything. */
export async function payrollRunStatus(env: PayrollEnv, tenantSlug: string, runId: string): Promise<PayrollRunStatus> {
  const slug = String(tenantSlug ?? "");
  const id = String(runId ?? "");
  const empty: PayrollRunStatus = {
    found: false, tenantSlug: slug, runId: id, state: null, rateTableVersion: null, totals: null, payGate: paymentGate(null),
  };
  if (!TENANT_SLUG_PATTERN.test(slug) || !RUN_ID_PATTERN.test(id) || !env.DB) return empty;
  const row = await env.DB.prepare(`SELECT state,rate_table_version,totals_json FROM payroll_runs WHERE id=? AND tenant_slug=?`)
    .bind(id, slug).first<{ state: PayrollRunState; rate_table_version: string; totals_json: string }>();
  if (!row) return empty;
  let totals: PayrollTotals | null = null;
  try { totals = JSON.parse(row.totals_json) as PayrollTotals; } catch { totals = null; }
  return {
    found: true, tenantSlug: slug, runId: id, state: row.state,
    rateTableVersion: row.rate_table_version, totals, payGate: paymentGate(row.state),
  };
}

// ---------------------------------------------------------------------------
// D1 sources (all tenant-scoped)
// ---------------------------------------------------------------------------
function isMissingTable(error: unknown): boolean {
  return /no such table/i.test(String(error));
}

async function safeAll<T>(db: PayrollDb, sql: string, values: unknown[]): Promise<T[] | null> {
  try {
    return (await db.prepare(sql).bind(...values).all<T>()).results;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

async function loadEmployees(db: PayrollDb, tenantSlug: string): Promise<RunSheetPerson[] | null> {
  const rows = await safeAll<{
    employee_id: string; name: string; monthly_salary_minor: number | null; allowances_minor: number | null;
    bonus_minor: number | null; hourly_rate_minor: number | null; insurable_wage_minor: number | null;
    other_deductions_minor: number | null;
  }>(db, `SELECT employee_id,name,monthly_salary_minor,allowances_minor,bonus_minor,hourly_rate_minor,insurable_wage_minor,other_deductions_minor
    FROM payroll_employees WHERE tenant_slug=? AND active=1 ORDER BY employee_id`, [tenantSlug]);
  if (!rows) return null;
  const egp = (minor: number | null) => minor === null ? null : egpStringFromMinor(minor);
  return rows.map(row => ({
    employeeId: row.employee_id, name: row.name,
    monthlySalary: egp(row.monthly_salary_minor), allowances: egp(row.allowances_minor),
    bonus: egp(row.bonus_minor), hourlyRate: egp(row.hourly_rate_minor),
    insurableWage: egp(row.insurable_wage_minor), otherDeductions: egp(row.other_deductions_minor),
  }));
}

async function loadShifts(db: PayrollDb, tenantSlug: string): Promise<TimesheetShiftInput[] | null> {
  const rows = await safeAll<{ employee_id: string; work_date: string; clock_in: string | null; clock_out: string | null; break_minutes: number | null }>(
    db, `SELECT employee_id,work_date,clock_in,clock_out,break_minutes FROM payroll_shifts
      WHERE tenant_slug=? ORDER BY work_date, employee_id, id`, [tenantSlug]);
  if (!rows) return null;
  return rows.map(row => ({
    employeeId: row.employee_id, date: row.work_date, clockIn: row.clock_in,
    clockOut: row.clock_out, breakMinutes: row.break_minutes,
  }));
}

async function loadRateTable(db: PayrollDb, tenantSlug: string, version: string | null, onDate: string): Promise<PayrollRateTable | null> {
  const sql = version
    ? `SELECT table_json,source_url FROM payroll_rate_tables WHERE tenant_slug=? AND version=?`
    : `SELECT table_json,source_url FROM payroll_rate_tables WHERE tenant_slug=? AND effective_from<=?
       ORDER BY effective_from DESC, version DESC LIMIT 1`;
  const values = version ? [tenantSlug, version] : [tenantSlug, onDate];
  try {
    const row = await db.prepare(sql).bind(...values).first<{ table_json: string; source_url: string | null }>();
    if (!row) return null;
    const parsed = JSON.parse(row.table_json) as PayrollRateTable;
    if (!parsed || typeof parsed !== "object") return null;
    return { ...parsed, sourceUrl: parsed.sourceUrl ?? row.source_url ?? null };
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Entry point for business-skills.ts (read-only preview)
// ---------------------------------------------------------------------------
function periodFromBrief(brief: string): PayrollPeriod | null {
  const range = /period=(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/u.exec(brief);
  const pay = /pay=(\d{4}-\d{2}-\d{2})/u.exec(brief);
  if (!range) return null;
  const period = { start: range[1], end: range[2], payDate: pay ? pay[1] : range[2] };
  return isIsoDate(period.start) && isIsoDate(period.end) && isIsoDate(period.payDate) ? period : null;
}

/**
 * The deterministic report path `runBusinessSkill` calls. It is READ-ONLY: it
 * computes and renders the run sheet, it never stages, approves or pays. The
 * brief may carry one CSV (a people sheet or a timesheet) and an optional
 * `period=START..END` / `pay=DATE`; everything else comes from D1 for the
 * tenant.
 */
export async function runPayrollEg(env: PayrollEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  if (!TENANT_SLUG_PATTERN.test(String(tenantSlug ?? ""))) throw new Error("invalid_tenant_slug");
  const text = String(brief ?? "");
  const period = periodFromBrief(text) ?? cairoMonth(now);
  let people: RunSheetPerson[] = [];
  let shifts: TimesheetShiftInput[] = [];
  const notes: string[] = [];
  const csv = text.trim();
  if (csv && /[,\t]/u.test(csv) && csv.includes("\n")) {
    try {
      const kind = detectCsvKind(csv);
      if (kind === "timesheet") shifts = parseShiftsCsv(csv);
      else if (kind === "people") people = parsePeopleCsv(csv);
      else notes.push("CSV غير مفهوم: لازم أعمدة الموظف والتاريخ والحضور/الانصراف، أو الموظف والراتب.");
    } catch (error) {
      notes.push("CSV غير مفهوم: " + String((error as Error)?.message ?? error));
    }
  }
  if (env.DB) {
    if (!people.length) people = (await loadEmployees(env.DB, tenantSlug)) ?? [];
    if (!shifts.length) shifts = (await loadShifts(env.DB, tenantSlug)) ?? [];
  }
  const rateTable = env.DB ? await loadRateTable(env.DB, tenantSlug, null, period.payDate) : null;
  const run = computePayrollRun({ tenantSlug, period, rateTable, people, shifts });
  const header = [
    `الفترة: ${period.start} إلى ${period.end} (تاريخ الدفع ${period.payDate})${periodFromBrief(text) ? "" : " — افتراضي الشهر الحالي بتوقيت القاهرة؛ اذكر period=START..END لتغييره"}`,
    ...notes,
    "الوضع: معاينة فقط — مفيش تجهيز ولا اعتماد ولا دفع في هذا المسار.",
  ];
  return header.join("\n") + "\n\n" + renderPayrollDocument(run);
}

// ---------------------------------------------------------------------------
// Rendering: MSA document, Egyptian speech
// ---------------------------------------------------------------------------
function flagText(flag: PayrollFlag): string {
  const where = [flag.employeeId ? `الموظف ${flag.employeeId}` : "", flag.date ? `يوم ${flag.date}` : ""].filter(Boolean).join("، ");
  return `- [${flag.severity === "blocking" ? "مانع" : "تنبيه"}] ${flag.label}${where ? ` (${where})` : ""}: ${flag.detail}`;
}

export function renderPayrollDocument(run: PayrollRun): string {
  const lines: string[] = [];
  lines.push(`# كشف مرتبات مصر — ${run.period.start} إلى ${run.period.end}`);
  lines.push("");
  lines.push(`- المنشأة: ${run.tenantSlug}`);
  lines.push(`- تاريخ الدفع: ${run.period.payDate} (${run.timezone})`);
  lines.push(`- نسخة جدول النسب: ${run.rateTableVersion}${run.rateTableSource ? ` — المصدر: ${run.rateTableSource}` : ""}`);
  lines.push(`- العملة: الجنيه المصري (${run.currency})`);
  lines.push(`- الحالة: ${run.state === "preview" ? "معاينة (غير محفوظ)" : run.state === "pending_approval" ? "بانتظار اعتماد المالك" : run.state === "approved" ? "معتمد" : "مرفوض"}`);
  lines.push(`- الاعتماد: البوابة الأولى اعتماد الكشف؛ البوابة الثانية الدفع عبر R4. مفيش دفع من هذه المهارة.`);
  lines.push("");
  if (run.flags.length) {
    lines.push("## ملاحظات على مستوى الكشف");
    for (const flag of run.flags) lines.push(flagText(flag));
    lines.push("");
  }
  lines.push("## الموظفون");
  lines.push("| الموظف | الإجمالي | تأمينات الموظف | الضريبة | خصومات أخرى | الصافي | الساعات | جاهز للاعتماد |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const line of run.lines) {
    const hours = line.hoursUnknownShifts
      ? `${formatMinutes(line.hoursMinutes)} + ${line.hoursUnknownShifts} وردية غير مكتملة`
      : formatMinutes(line.hoursMinutes);
    lines.push(`| ${line.employeeId} — ${line.name} | ${formatEgp(line.grossMinor)} | ${formatEgp(line.employeeSiMinor)} | ${formatEgp(line.taxMinor)} | ${formatEgp(line.otherDeductionsMinor + line.ruleDeductionsMinor)} | ${formatEgp(line.netMinor)} | ${hours} | ${line.readyForApproval ? "نعم" : "لا"} |`);
  }
  lines.push("");
  const openFlags = run.lines.flatMap(line => line.flags);
  if (openFlags.length) {
    lines.push("## ملاحظات الموظفين");
    for (const flag of openFlags) lines.push(flagText(flag));
    lines.push("");
  }
  lines.push("## الإجماليات");
  lines.push(`- عدد الموظفين: ${run.totals.employees} — جاهز للاعتماد: ${run.totals.readyForApproval}`);
  lines.push(`- إجمالي الأجور المعروف: ${formatEgp(run.totals.grossMinor)}`);
  lines.push(`- تأمينات الموظفين المحسوبة: ${formatEgp(run.totals.employeeSiMinor)}`);
  lines.push(`- حصة صاحب العمل: ${formatEgp(run.totals.employerSiMinor)}`);
  lines.push(`- الضريبة المحسوبة: ${formatEgp(run.totals.taxMinor)}`);
  lines.push(`- إجمالي الخصومات الأخرى: ${formatEgp(run.totals.otherDeductionsMinor)}`);
  lines.push(`- صافي المرتبات المعروف: ${formatEgp(run.totals.netMinor)}${run.totals.unavailableNetCount ? ` — والصافي غير متاح لـ ${run.totals.unavailableNetCount} موظف` : ""}`);
  lines.push(`- النقد المطلوب (أجور + حصة صاحب العمل): ${formatEgp(run.totals.cashNeededMinor)}`);
  lines.push("");
  lines.push("## حدود وافتراضات");
  lines.push("- كل نسبة أو شريحة أو حد تأميني يأتي من نسخة جدول النسب المرفوعة فقط؛ المهارة لا تحتوي أي نسبة مدمجة.");
  lines.push("- «غير متاح» يعني أن الرقم لم يُقدَّم، وليس صفرًا؛ لا يُخترع صافي بدون ضريبة وتأمينات.");
  lines.push("- ضريبة المرتبات هنا شهريًا بطريقة سنوية تقريبية من الجدول؛ نموذج المرتبات الرسمي لهيئة الضرائب والمحاسب هما المرجع.");
  lines.push("- الساعات: الوردية بحضور بدون انصراف لا تُحسب ولا تُفترض لها ساعات.");
  lines.push("- هذا الكشف ليس بديلًا عن المحاسب ولا عن اعتماد MSA/ETA الرسمي.");
  return lines.join("\n");
}

export function renderPayrollSpeech(run: PayrollRun): string {
  const net = run.totals.netMinor;
  const head = run.totals.employees
    ? `كشف المرتبات من ${run.period.start} لـ ${run.period.end}: ${run.totals.employees} موظف.`
    : "كشف المرتبات فاضي، مفيش موظفين.";
  const total = net
    ? `صافي المرتبات المعروف ${formatEgp(net)}${run.totals.unavailableNetCount ? `، وغير متاح لـ ${run.totals.unavailableNetCount} موظف` : ""}.`
    : "صافي المرتبات غير متاح لأن في أرقام أو ملاحظات مانعة.";
  const blocking = [...run.flags, ...run.lines.flatMap(line => line.flags)].filter(flag => flag.severity === "blocking").length;
  const flags = blocking
    ? `في ${blocking} ملاحظة مانعة لازم تتحل قبل الاعتماد.`
    : "مفيش ملاحظات مانعة، والكشف جاهز للاعتماد.";
  return `${head} ${total} ${flags} الكشف بيتعتمد أولًا، والدفع بعد كده بموافقة تانية منفصلة عبر R4، ومفيش دفع من هنا.`;
}
