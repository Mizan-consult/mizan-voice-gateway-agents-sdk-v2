// ============================================================================
// Proposal Builder — discovery notes + rate card -> costed proposal in EGP
// ============================================================================
// Destination: src/lib/skills/proposal-builder.ts
//
// What it does:
//   1. costs the scope line by line from the owner's rate card;
//   2. renders the customer document (MSA) and an owner summary (Egyptian);
//   3. records it in `business_documents` linked to one `business_opportunities`
//      row, advances that opportunity to `quotation` and queues an approval in
//      `company_tasks` (state `review`). Nothing is ever sent from here.
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug; the tenant comes
//     from the caller's session, never from the document or the model;
//   - no price, quantity, discount or lead time is invented: a line without a
//     rate or a quantity stays a labelled placeholder with a null total,
//     never a zero;
//   - the subtotal is the sum of the line totals, and VAT is a separate field
//     (standard rate 14% since 2017/2018, VAT Law 67/2016 art. 3);
//   - money is EGP with the ISO code, dates are Africa/Cairo, the customer
//     document is MSA, the spoken summary is Egyptian Arabic;
//   - there is no send and no external write without an explicit owner
//     approval, and this module has no send path at all.
//
// It has no runtime imports on purpose (like cash-flow-snapshot): it runs
// unchanged in the Worker, under `node --test`, and in the skill's own test.
// The local D1 writes mirror business-core's tenant-scoped contracts
// (`recordDocument`, `updateOpportunity`, `getBusinessReceipt`): every write
// is re-read before it is reported as done.

export const PROPOSAL_SKILL_ID = "proposal-builder";
export const PROPOSAL_CURRENCY = "EGP";
export const EGYPT_TIMEZONE = "Africa/Cairo";
// Standard VAT rate for goods and services since fiscal year 2017/2018
// (VAT Law 67 of 2016, article 3). The rate card must still state its rate,
// and an exempt service passes vatApplicable:false; nothing is applied silently.
export const EGYPT_STANDARD_VAT_PERCENT = 14;
export const PLACEHOLDER_RATE = "السعر مطلوب من المالك";
export const PLACEHOLDER_QUANTITY = "الكمية مطلوبة";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const RECORD_ID = /^[a-zA-Z0-9_-]{1,96}$/u;
const DOCUMENT_MAX = 8000;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface ProposalStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface ProposalDb {
  prepare(sql: string): ProposalStatement;
}
export interface ProposalEnv {
  DB: ProposalDb;
}

// ---------------------------------------------------------------------------
// Money: integer piastres internally, EGP with the ISO code outside
// ---------------------------------------------------------------------------
const toMinor = (egp: number): number => Math.round(egp * 100);
const fromMinor = (minor: number): number => minor / 100;
const MONEY_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** An amount that does not exist is never printed as zero. */
export function formatEgp(amountEgp: number | null | undefined): string {
  return typeof amountEgp === "number" && Number.isFinite(amountEgp)
    ? PROPOSAL_CURRENCY + " " + MONEY_FORMAT.format(amountEgp)
    : "____";
}

const CAIRO_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: EGYPT_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit",
});

/** YYYY-MM-DD on the Cairo calendar (Africa/Cairo), whatever the host zone. */
export function cairoDate(now: Date): string {
  const parts = CAIRO_DATE.formatToParts(now);
  const part = (type: string): string => parts.find(entry => entry.type === type)?.value ?? "";
  return part("year") + "-" + part("month") + "-" + part("day");
}

function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const at = Date.UTC(year, month - 1, day) + days * 86_400_000;
  const next = new Date(at);
  return next.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------
export class ProposalInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalInputError";
  }
}

export interface DiscoveryScopeLine {
  code: string;
  description?: string;
  /** Units of the rate card's unit. Omitted or null means "not known yet". */
  quantity?: number | null;
}

export interface DiscoveryNotes {
  customerName: string;
  projectTitle: string;
  /** What the customer asked for, in their own words. */
  requestSummary: string;
  scope: DiscoveryScopeLine[];
  notIncluded?: string[];
  assumptions?: string[];
  constraints?: string[];
  deadlineNote?: string;
}

export interface RateCardLine {
  code: string;
  description: string;
  unit: string;
  /** EGP, VAT exclusive. null means the owner has not priced this code. */
  unitPriceEgp: number | null;
}

export interface RateCard {
  currency: "EGP";
  vatPercent: number;
  effectiveFrom?: string;
  lines: RateCardLine[];
}

export interface PaymentTerm {
  label: string;
  /** Share of the total. null means the owner has not set it. */
  percent: number | null;
}

export interface ProposalTerms {
  validityDays?: number | null;
  paymentTerms?: string;
  paymentSchedule?: PaymentTerm[];
  warranty?: string;
  changeOrder?: string;
}

// ---------------------------------------------------------------------------
// Step 1: costing (pure; no D1, no clock)
// ---------------------------------------------------------------------------
export interface ProposalLine {
  code: string;
  description: string;
  unit: string | null;
  quantity: number | null;
  unitPriceEgp: number | null;
  /** null when unpriced. It is never 0 as a stand-in for "unknown". */
  totalEgp: number | null;
  placeholder: string | null;
}

export interface ProposalCosting {
  currency: "EGP";
  lines: ProposalLine[];
  /** Sum of the priced line totals only. */
  pricedSubtotalEgp: number;
  /** null when VAT is not applicable (owner says exempt). */
  vatPercent: number | null;
  /** Always a separate field: never folded into the subtotal. */
  vatEgp: number | null;
  /** Subtotal + VAT. Provisional while any line is a placeholder. */
  totalEgp: number;
  complete: boolean;
  placeholderCount: number;
  warnings: string[];
}

export interface CostingInput {
  discovery: DiscoveryNotes;
  rateCard: RateCard;
  vatApplicable?: boolean;
}

export function costProposal(input: CostingInput): ProposalCosting {
  const { discovery, rateCard } = input;
  if (rateCard.currency !== PROPOSAL_CURRENCY) throw new ProposalInputError("rate_card_currency_must_be_egp");
  const vatPercent = rateCard.vatPercent;
  if (typeof vatPercent !== "number" || !Number.isFinite(vatPercent) || vatPercent < 0 || vatPercent > 100) {
    throw new ProposalInputError("rate_card_vat_percent_invalid");
  }
  if (!Array.isArray(discovery.scope) || discovery.scope.length === 0) throw new ProposalInputError("scope_required");
  if (!Array.isArray(rateCard.lines)) throw new ProposalInputError("rate_card_lines_required");
  if (typeof discovery.customerName !== "string" || !discovery.customerName.trim()) throw new ProposalInputError("customer_name_required");
  if (typeof discovery.projectTitle !== "string" || !discovery.projectTitle.trim()) throw new ProposalInputError("project_title_required");
  if (typeof discovery.requestSummary !== "string" || !discovery.requestSummary.trim()) throw new ProposalInputError("request_summary_required");
  const rates = new Map<string, RateCardLine>();
  for (const rate of rateCard.lines) {
    if (!rate || typeof rate.code !== "string" || !rate.code.trim()) throw new ProposalInputError("rate_code_required");
    if (rates.has(rate.code)) throw new ProposalInputError("duplicate_rate_code:" + rate.code);
    if (rate.unitPriceEgp !== null && (!Number.isFinite(rate.unitPriceEgp) || rate.unitPriceEgp < 0)) {
      throw new ProposalInputError("rate_price_invalid:" + rate.code);
    }
    rates.set(rate.code, rate);
  }

  const warnings: string[] = [];
  const lines: ProposalLine[] = discovery.scope.map(item => {
    const rate = rates.get(item.code);
    const quantity = item.quantity ?? null;
    if (quantity !== null && (!Number.isFinite(quantity) || quantity <= 0)) {
      throw new ProposalInputError("quantity_invalid:" + item.code);
    }
    const description = String(item.description ?? rate?.description ?? item.code).trim().slice(0, 200);
    let placeholder: string | null = null;
    let totalEgp: number | null = null;
    if (!rate || rate.unitPriceEgp === null) {
      placeholder = PLACEHOLDER_RATE;
      warnings.push("بند بلا سعر في قائمة الأسعار: " + item.code);
    } else if (quantity === null) {
      placeholder = PLACEHOLDER_QUANTITY;
      warnings.push("بند بلا كمية: " + item.code);
    } else {
      totalEgp = fromMinor(Math.round(quantity * toMinor(rate.unitPriceEgp)));
    }
    return {
      code: item.code, description, unit: rate?.unit ?? null, quantity,
      unitPriceEgp: rate?.unitPriceEgp ?? null, totalEgp, placeholder,
    };
  });

  // Accumulated in piastres. Unpriced lines contribute nothing to the sum and
  // are counted separately; they are never treated as a zero amount.
  const pricedMinor = lines.reduce((sum, line) => line.totalEgp === null ? sum : sum + toMinor(line.totalEgp), 0);
  const vatApplicable = input.vatApplicable !== false;
  const vatBasisPoints = Math.round(vatPercent * 100);
  const vatMinor = vatApplicable ? Math.round(pricedMinor * vatBasisPoints / 10_000) : 0;
  const placeholderCount = lines.filter(line => line.totalEgp === null).length;
  return {
    currency: PROPOSAL_CURRENCY,
    lines,
    pricedSubtotalEgp: fromMinor(pricedMinor),
    vatPercent: vatApplicable ? vatPercent : null,
    vatEgp: vatApplicable ? fromMinor(vatMinor) : null,
    totalEgp: fromMinor(pricedMinor + vatMinor),
    complete: placeholderCount === 0,
    placeholderCount,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Step 2: payment schedule (arithmetic on the stated total, never a new term)
// ---------------------------------------------------------------------------
export interface PaymentScheduleRow {
  label: string;
  percent: number | null;
  amountEgp: number | null;
}

export function paymentSchedule(costing: ProposalCosting, terms?: ProposalTerms): PaymentScheduleRow[] {
  const rows = Array.isArray(terms?.paymentSchedule) ? terms.paymentSchedule : [];
  if (!rows.length) {
    return [
      { label: "الدفعة المقدمة", percent: null, amountEgp: null },
      { label: "الدفعة عند التسليم", percent: null, amountEgp: null },
    ];
  }
  let percentSum = 0;
  const totalMinor = toMinor(costing.totalEgp);
  const schedule: PaymentScheduleRow[] = rows.map(row => {
    const label = String(row?.label ?? "").trim() || "دفعة";
    const percent = row?.percent ?? null;
    if (percent !== null) {
      if (!Number.isFinite(percent) || percent <= 0 || percent > 100) throw new ProposalInputError("payment_percent_invalid");
      percentSum += percent;
    }
    return {
      label, percent,
      amountEgp: percent === null ? null : fromMinor(Math.round(totalMinor * percent / 100)),
    };
  });
  // Compared in minor units: 99.999999 is 100, so no 0.00 remainder row appears.
  const percentMinor = Math.round(percentSum * 100);
  if (percentMinor > 10_000) throw new ProposalInputError("payment_schedule_over_100");
  if (percentMinor > 0 && percentMinor < 10_000) {
    const restMinor = 10_000 - percentMinor;
    schedule.push({ label: "الباقي غير مجدول", percent: restMinor / 100, amountEgp: fromMinor(Math.round(totalMinor * restMinor / 10_000)) });
  }
  return schedule;
}

// ---------------------------------------------------------------------------
// Step 3: the customer document (MSA)
// ---------------------------------------------------------------------------
export interface ProposalDocumentInput {
  proposalNumber: string;
  /** YYYY-MM-DD on the Cairo calendar. */
  issuedOn: string;
  discovery: DiscoveryNotes;
  costing: ProposalCosting;
  terms?: ProposalTerms;
}

export function renderProposalDocument(input: ProposalDocumentInput): string {
  const { costing, discovery, terms } = input;
  const out: string[] = [];
  const validityDays = terms?.validityDays;
  const validUntil = typeof validityDays === "number" && Number.isInteger(validityDays) && validityDays > 0
    ? addDays(input.issuedOn, validityDays) : null;

  out.push("# عرض سعر", "");
  out.push("- رقم العرض: " + input.proposalNumber);
  out.push("- تاريخ الإصدار: " + input.issuedOn + " (توقيت القاهرة)");
  out.push("- العملة: EGP (الجنيه المصري)");
  out.push("- صلاحية العرض: " + (validUntil ? "حتى " + validUntil + " (" + validityDays + " يومًا)" : "____ يومًا (يحددها المالك)"), "");

  out.push("## العميل");
  out.push("- الاسم: " + discovery.customerName.trim().slice(0, 120));
  out.push("- المشروع: " + discovery.projectTitle.trim().slice(0, 160), "");

  out.push("## ما طلبته");
  out.push(discovery.requestSummary.trim().slice(0, 2000), "");

  out.push("## نطاق العمل");
  costing.lines.forEach((line, index) => {
    const quantity = line.quantity === null ? "الكمية تحدد" : String(line.quantity) + (line.unit ? " " + line.unit : "");
    out.push(index + 1 + ". " + line.description + " (" + quantity + ")");
  });
  out.push("");

  out.push("## غير مشمول في العرض");
  const notIncluded = (discovery.notIncluded ?? []).filter(item => String(item).trim());
  out.push(...(notIncluded.length ? notIncluded.map(item => "- " + String(item).trim()) : ["- لم يحدد المالك بنودًا غير مشمولة؛ تُراجع قبل الإرسال."]));
  out.push("");

  out.push("## الافتراضات");
  const assumptions = (discovery.assumptions ?? []).filter(item => String(item).trim());
  out.push(...(assumptions.length ? assumptions.map(item => "- " + String(item).trim()) : ["- لا افتراضات إضافية مسجلة."]));

  const constraints = (discovery.constraints ?? []).filter(item => String(item).trim());
  if (constraints.length) {
    out.push("", "## قيود وملاحظات");
    out.push(...constraints.map(item => "- " + String(item).trim()));
  }
  if (discovery.deadlineNote?.trim()) out.push("", "## المواعيد", "- " + discovery.deadlineNote.trim());

  out.push("", "## التسعير", "| # | البند | الكمية | سعر الوحدة | الإجمالي |", "|---|---|---|---|---|");
  costing.lines.forEach((line, index) => {
    const quantity = line.quantity === null ? "—" : String(line.quantity) + (line.unit ? " " + line.unit : "");
    const unit = line.unitPriceEgp === null ? "—" : formatEgp(line.unitPriceEgp);
    const total = line.totalEgp === null ? "____ (" + (line.placeholder ?? "بانتظار بيانات") + ")" : formatEgp(line.totalEgp);
    out.push("| " + (index + 1) + " | " + line.description + " | " + quantity + " | " + unit + " | " + total + " |");
  });
  out.push("");
  out.push("- المجموع الفرعي" + (costing.complete ? "" : " (بنود مسعّرة فقط)") + ": " + formatEgp(costing.pricedSubtotalEgp));
  out.push("- ضريبة القيمة المضافة" + (costing.vatPercent === null ? " (غير مطبقة)" : " (" + costing.vatPercent + "%)") + ": " +
    (costing.vatEgp === null ? "غير مطبقة" : formatEgp(costing.vatEgp)));
  out.push("- الإجمالي" + (costing.complete ? "" : " المؤقت") + " شامل الضريبة: " + formatEgp(costing.totalEgp));
  if (!costing.complete) {
    out.push("- بنود بلا سعر أو كمية: " + costing.placeholderCount + " — لا تُحسب بصفر، وتنتظر بيانات المالك.");
  }
  out.push("");

  out.push("## الشروط");
  out.push("- صلاحية العرض: " + (validUntil ? validUntil : "____ (يحددها المالك)"));
  out.push("- شروط الدفع: " + (terms?.paymentTerms?.trim() || "____ (يحددها المالك)"));
  out.push("- الضمان: " + (terms?.warranty?.trim() || "____ (يحدده المالك)"));
  out.push("- تغييرات النطاق: " + (terms?.changeOrder?.trim() || "بموافقة مكتوبة من العميل قبل التنفيذ"));
  out.push("- الأسعار بالجنيه المصري EGP" + (costing.vatPercent === null
    ? " دون ضريبة قيمة مضافة (حسب المالك)."
    : "، وضريبة القيمة المضافة " + costing.vatPercent + "% معروضة بشكل منفصل."));
  out.push("");

  out.push("## جدول الدفع", "| الدفعة | النسبة | المبلغ |", "|---|---|---|");
  for (const row of paymentSchedule(costing, terms)) {
    out.push("| " + row.label + " | " + (row.percent === null ? "____%" : row.percent + "%") + " | " +
      (row.amountEgp === null ? "____" : formatEgp(row.amountEgp)) + " |");
  }
  out.push("", "الدفع يُحصّل يدويًا بعد اعتماد المالك عبر Paymob أو Fawry أو InstaPay، ولا يُنشأ إيصال أو رابط دفع من هذا المستند.");
  out.push("");

  out.push("## الخطوة التالية");
  out.push("يراجع العميل البنود والافتراضات ويوقّع العرض، وبعد ذلك يبدأ التنفيذ وفق جدول الدفع.");
  out.push("");
  out.push("## التوقيع");
  out.push("العميل: ____________________  التاريخ: ____________");
  out.push("ميزان / المنشأة: ____________________  التاريخ: ____________");
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Step 4: the owner summary (Egyptian Arabic, speech-first)
// ---------------------------------------------------------------------------
export function proposalSummaryEgyptianAr(costing: ProposalCosting): string {
  const vat = costing.vatEgp === null ? "من غير ضريبة" : "زائد ضريبة " + formatEgp(costing.vatEgp);
  const placeholders = costing.placeholderCount
    ? " فيه " + costing.placeholderCount + " بند محتاج سعر أو كمية منك، فالمجموع مؤقت."
    : "";
  return "عرض السعر جاهز للمراجعة: " + formatEgp(costing.pricedSubtotalEgp) + " قبل الضريبة، " + vat +
    "، والإجمالي " + formatEgp(costing.totalEgp) + "." + placeholders;
}

// ---------------------------------------------------------------------------
// Step 5: persist the document, link the opportunity, queue the approval
// ---------------------------------------------------------------------------
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Same derivation as business-core's internal derivedId: tenant is in the hash. */
async function derivedId(prefix: string, domain: string, tenantSlug: string, key: string): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([domain, tenantSlug, key]));
  return prefix + digest.slice(0, 40);
}

/**
 * Minimal contact masking for text stored in company_tasks. The tenant-wide
 * implementation is crypto.redactPII; this copy stays local so the module has
 * no runtime imports, and it only ever removes, never rewrites, a value.
 */
export function maskContactDetails(text: string): string {
  return String(text ?? "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[بريد إلكتروني]")
    .replace(/(^|[^\d])((?:\+?20|0)?1[0125]\d{8})(?!\d)/gu, (_match, lead: string) => lead + "[رقم موبايل]")
    .replace(/(^|[^\d])(\d{13,19})(?!\d)/gu, (_match, lead: string) => lead + "[رقم طويل]");
}

export interface OpportunityRow {
  id: string;
  title: string;
  stage: string;
  value_egp: number | null;
}

/** Tenant-scoped read of one opportunity; another tenant's row is not found. */
export async function readOpportunity(env: ProposalEnv, tenantSlug: string, opportunityId: string): Promise<OpportunityRow | null> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug) || !RECORD_ID.test(opportunityId)) return null;
  return await env.DB.prepare(
    "SELECT id,title,stage,value_egp FROM business_opportunities WHERE id=? AND tenant_slug=?",
  ).bind(opportunityId, tenantSlug).first<OpportunityRow>() ?? null;
}

export interface ProposalSaveInput extends CostingInput {
  opportunityId: string;
  terms?: ProposalTerms;
  now?: Date;
  idempotencyKey?: string;
}

export interface SavedProposal {
  ok: boolean;
  detail: string;
  proposalNumber?: string;
  documentId?: string;
  reference?: string;
  /** The approval task the owner must act on before anything is sent. */
  approvalTaskId?: string | null;
  approvalState?: "review" | "not_queued";
  costing?: ProposalCosting;
  /** True only when the document row was re-read for this tenant. */
  verified?: boolean;
  warnings?: string[];
  externalExecution: false;
  sendPerformed: false;
  canSend: false;
}

export async function saveProposal(env: ProposalEnv, tenantSlug: string, input: ProposalSaveInput): Promise<SavedProposal> {
  const fail = (detail: string): SavedProposal => ({
    ok: false, detail, externalExecution: false, sendPerformed: false, canSend: false,
  });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  if (typeof input?.opportunityId !== "string" || !RECORD_ID.test(input.opportunityId)) return fail("invalid_opportunity_id");

  const opportunity = await readOpportunity(env, tenantSlug, input.opportunityId);
  if (!opportunity) return fail("opportunity_not_found_for_tenant");

  let costing: ProposalCosting;
  try {
    costing = costProposal(input);
  } catch (error) {
    return fail(error instanceof ProposalInputError ? error.message : "proposal_costing_failed");
  }

  const now = input.now ?? new Date();
  const issuedOn = cairoDate(now);
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug, opportunity: opportunity.id, issued: issuedOn,
    discovery: input.discovery, rateCard: input.rateCard, terms: input.terms ?? null,
    vat: input.vatApplicable !== false,
  }));
  const proposalNumber = "PS-" + issuedOn.replace(/-/gu, "") + "-" + fingerprint.slice(0, 6).toUpperCase();
  const approvalTaskId = "owner-" + await sha256Hex(JSON.stringify(["proposal-approval-v1", tenantSlug, opportunity.id, proposalNumber]));
  const reference = ("opp:" + opportunity.id + ";proposal:" + proposalNumber + ";approval:" + approvalTaskId).slice(0, 256);
  let documentText: string;
  try {
    documentText = renderProposalDocument({ proposalNumber, issuedOn, discovery: input.discovery, costing, terms: input.terms });
  } catch {
    return fail("proposal_document_invalid");
  }
  const title = maskContactDetails("عرض سعر " + input.discovery.projectTitle + " — " + input.discovery.customerName).slice(0, 200);
  const idempotencyKey = input.idempotencyKey ?? "proposal:" + reference;

  const documentId = await derivedId("doc-", "proposal-document-v1", tenantSlug, idempotencyKey);
  try {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)",
    ).bind(documentId, tenantSlug, "quotation", title, reference).run();
  } catch {
    return fail("document_store_unavailable");
  }
  // Success is proven by a tenant-scoped re-read, not by the insert's return.
  const savedDocument = await env.DB.prepare(
    "SELECT id,kind,title,reference FROM business_documents WHERE id=? AND tenant_slug=?",
  ).bind(documentId, tenantSlug).first<{ id: string; kind: string; title: string; reference: string }>();
  if (!savedDocument) return fail("document_not_verified");

  // Approval: a local review row, never a send. The owner approves or rejects it
  // through the company API; this module has no path that marks it approved.
  const totalText = costing.complete ? formatEgp(costing.totalEgp) : "مؤقت " + formatEgp(costing.totalEgp) + " (بنود ناقصة)";
  const brief = maskContactDetails(
    "اعتماد وإرسال عرض السعر " + proposalNumber + " للعميل " + input.discovery.customerName +
    " (فرصة " + opportunity.id + ") — " + totalText + ". لا يُرسل شيء قبل الموافقة.",
  ).slice(0, 1000);
  const fullResult = maskContactDetails(documentText);
  const result = fullResult.length > DOCUMENT_MAX
    ? fullResult.slice(0, DOCUMENT_MAX - 80) + "\n… (النص الكامل في المستند " + documentId + ")"
    : fullResult;
  let approvalState: "review" | "not_queued" = "not_queued";
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(approvalTaskId, tenantSlug, PROPOSAL_SKILL_ID, brief, result, tenantSlug).run();
    const task = await env.DB.prepare(
      "SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?",
    ).bind(approvalTaskId, tenantSlug).first<{ state: string }>();
    if (task?.state === "review") approvalState = "review";
  } catch {
    approvalState = "not_queued";
  }

  // Advance the opportunity to quotation (never regress a later stage) and set
  // its value only from a complete, fully priced proposal.
  const warnings: string[] = [...costing.warnings];
  if (["new", "qualified"].includes(opportunity.stage)) {
    const value = costing.complete ? Math.round(costing.totalEgp) : null;
    await env.DB.prepare(
      `UPDATE business_opportunities SET stage='quotation', status='open', value_egp=COALESCE(?,value_egp), updated_at=unixepoch()
       WHERE id=? AND tenant_slug=? AND stage IN ('new','qualified')`,
    ).bind(value, opportunity.id, tenantSlug).run();
    const updated = await readOpportunity(env, tenantSlug, opportunity.id);
    if (updated?.stage !== "quotation") warnings.push("opportunity_stage_not_updated");
  }

  return {
    ok: true,
    detail: approvalState === "review"
      ? "Proposal recorded; approval queued before any send."
      : "Proposal recorded; the approval task could not be queued.",
    proposalNumber, documentId, reference,
    approvalTaskId: approvalState === "review" ? approvalTaskId : null,
    approvalState, costing, verified: true, warnings,
    externalExecution: false, sendPerformed: false, canSend: false,
  };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const proposalBuilderLabel: readonly [string, string] = [
  "عرض سعر ومقترح مشروع",
  "يحوّل ملاحظات الاكتشاف وقائمة الأسعار إلى عرض سعر بالجنيه المصري مع الضريبة منفصلة، ويحفظه مستندًا مرتبطًا بالفرصة وينتظر اعتماد المالك قبل أي إرسال.",
];

/**
 * `brief` is the structured JSON payload the owner chat prepares:
 * `{opportunityId, discovery, rateCard, terms?, vatApplicable?, idempotencyKey?}`.
 * Anything else is answered with what is missing, never with invented figures.
 */
export async function runProposalBuilder(env: ProposalEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(brief);
    payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    payload = null;
  }
  if (!payload) {
    return "محتاج تفاصيل العرض في صيغة منظمة: معرّف الفرصة، ملاحظات الاكتشاف، وقائمة الأسعار. ابعتها وأنا أحسب البنود بالجنيه المصري والضريبة لوحدها.";
  }
  const saved = await saveProposal(env, tenantSlug, {
    opportunityId: String(payload.opportunityId ?? ""),
    discovery: payload.discovery as DiscoveryNotes,
    rateCard: payload.rateCard as RateCard,
    terms: payload.terms as ProposalTerms | undefined,
    vatApplicable: payload.vatApplicable === false ? false : undefined,
    idempotencyKey: typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : undefined,
    now,
  });
  if (!saved.ok || !saved.costing) return "مقدرتش أجهز العرض: " + saved.detail;
  return [
    proposalSummaryEgyptianAr(saved.costing),
    "رقم العرض: " + saved.proposalNumber + " · المستند: " + saved.documentId,
    saved.approvalState === "review"
      ? "حطيت طلب اعتماد قبل أي إرسال، ومعرّفه: " + saved.approvalTaskId
      : "طلب الاعتماد محتاج متابعة من المالك.",
    "الإرسال ما حصلش. راجع العرض من البوابة واعتمده الأول.",
  ].join("\n");
}
