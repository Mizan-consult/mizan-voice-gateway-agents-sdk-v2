import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { calculateDeadline, calculateInstallment, calculateInvoice, calculatePayroll, calculateVat } from "./public-calculators";
import { jsonError } from "./access";
import { consumePublicMcpRequest } from "./request-limit";

function success(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 1) }] };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function calculate(run: () => unknown): CallToolResult {
  try {
    return success(run());
  } catch (error) {
    return failure(error instanceof Error ? error.message : "The calculation could not complete.");
  }
}

export function registerPublicTools(server: McpServer): void {
  server.registerTool("mizan_vat_calculator", {
    title: "Mizan VAT calculator",
    description: "Calculate net, VAT and total from an amount and a required caller-supplied VAT rate. Arithmetic only; not a tax determination, opinion or filing.",
    inputSchema: z.object({
      amount: z.number().min(0).max(1_000_000_000_000),
      vat_rate: z.number().min(0).max(100),
      amount_includes_vat: z.boolean().default(false),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ amount, vat_rate, amount_includes_vat }) => calculate(() => ({
    ...calculateVat({ amount, vatRate: vat_rate, amountIncludesVat: amount_includes_vat }),
    rate_source: "caller_supplied",
    assumptions: ["The caller supplied vat_rate; no statutory rate was inferred."],
    disclaimer: "Arithmetic only, not a tax determination, opinion or filing.",
  })));

  server.registerTool("mizan_payroll_calculator", {
    title: "Mizan payroll calculator",
    description: "Preview payroll arithmetic from a gross salary and caller-supplied insurance rates, income tax and deductions. Omitted inputs are treated as zero assumptions, not statutory rates. Does not file returns or move money.",
    inputSchema: z.object({
      gross_salary: z.number().min(0).max(1_000_000_000),
      employee_insurance_rate: z.number().min(0).max(100).default(0),
      employer_insurance_rate: z.number().min(0).max(100).default(0),
      income_tax: z.number().min(0).max(1_000_000_000).default(0),
      other_deductions: z.number().min(0).max(1_000_000_000).default(0),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ gross_salary, employee_insurance_rate, employer_insurance_rate, income_tax, other_deductions }) => calculate(() => ({
    ...calculatePayroll({
      grossSalary: gross_salary,
      employeeInsuranceRate: employee_insurance_rate,
      employerInsuranceRate: employer_insurance_rate,
      incomeTax: income_tax,
      otherDeductions: other_deductions,
    }),
    rate_source: "caller_supplied_or_zero_default",
    assumptions: ["Omitted insurance, income tax and deduction inputs are treated as zero caller assumptions, not legal rates."],
    disclaimer: "Arithmetic preview only; verify rates with the authority or a qualified accountant.",
  })));

  server.registerTool("mizan_deadline_calculator", {
    title: "Mizan deadline calculator",
    description: "Add calendar or business days to a date. The selected weekend is skipped for business days; the start date is not counted. Public holidays and exceptional closures are not calculated.",
    inputSchema: z.object({
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
      days: z.number().int().min(0).max(3650),
      business_days: z.boolean().default(false),
      weekend: z.enum(["fri-sat", "sat-sun"]).default("fri-sat"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ start_date, days, business_days, weekend }) => calculate(() => ({
    ...calculateDeadline({ startDate: start_date, days, businessDays: business_days, weekend }),
    assumptions: ["Business days skip only the selected weekend; public holidays and exceptional closures are not included."],
    disclaimer: "Calendar arithmetic only; confirm legal or official deadlines with the issuing authority.",
  })));

  server.registerTool("mizan_invoice_calculator", {
    title: "Mizan invoice calculator",
    description: "Calculate line totals, subtotal, caller-supplied VAT and invoice total. Arithmetic only; not a tax determination or legal invoice.",
    inputSchema: z.object({
      items: z.array(z.object({
        quantity: z.number().min(0).max(1_000_000),
        unit_price: z.number().min(0).max(1_000_000_000_000),
        discount: z.number().min(0).max(1_000_000_000_000).default(0),
      })).min(1).max(100),
      vat_rate: z.number().min(0).max(100),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ items, vat_rate }) => calculate(() => ({
    ...calculateInvoice({
      items: items.map(item => ({ quantity: item.quantity, unitPrice: item.unit_price, discount: item.discount })),
      vatRate: vat_rate,
    }),
    currency: "EGP",
    rate_source: "caller_supplied",
    assumptions: ["All prices and discounts are in EGP and vat_rate was supplied by the caller."],
    disclaimer: "Arithmetic only, not a tax invoice, tax determination or filing.",
  })));

  server.registerTool("mizan_installment_calculator", {
    title: "Mizan installment calculator",
    description: "Estimate monthly installment arithmetic using a caller-supplied annual rate and flat or declining-balance method. Not a loan offer or financial advice.",
    inputSchema: z.object({
      principal: z.number().min(0).max(1_000_000_000_000),
      down_payment: z.number().min(0).max(1_000_000_000_000).default(0),
      months: z.number().int().min(1).max(600),
      annual_rate: z.number().min(0).max(100),
      method: z.enum(["flat", "declining"]).default("flat"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ principal, down_payment, months, annual_rate, method }) => calculate(() => ({
    ...calculateInstallment({
      principal,
      downPayment: down_payment,
      months,
      annualRate: annual_rate,
      method,
    }),
    currency: "EGP",
    rate_source: "caller_supplied",
    assumptions: [
      method === "flat"
        ? "Flat method charges annual_rate on the full financed amount for the whole term."
        : "Declining method uses a fixed monthly payment on the reducing balance.",
      "Monthly rounding can make the final payment differ slightly from the displayed monthly payment.",
    ],
    disclaimer: "Arithmetic estimate only; not a loan offer, quote or financial advice. Confirm fees and terms with the provider.",
  })));
}

export function createPublicServer(): McpServer {
  const server = new McpServer({ name: "mizan-public", version: "0.1.0" });
  registerPublicTools(server);
  return server;
}

export async function publicMcpApi(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp/public") return null;

  const limit = await consumePublicMcpRequest(request);
  if (!limit.allowed) {
    return jsonError(429, "Rate limit reached", { "Retry-After": String(limit.retryAfterSeconds) });
  }

  const handler = createMcpHandler(() => createPublicServer(), {
    route: "/mcp/public",
    legacy: "stateless",
    responseMode: "auto",
    maxRequestBodySize: 32 * 1024,
    allowedHostnames: ["mizanconsult.com", "www.mizanconsult.com", "localhost", "127.0.0.1"],
    allowedOriginHostnames: ["mizanconsult.com", "www.mizanconsult.com", "localhost", "127.0.0.1"],
    corsOptions: {
      origin: "https://mizanconsult.com",
      methods: "GET, POST, DELETE, OPTIONS",
      headers: "Content-Type, mcp-session-id, mcp-protocol-version",
      exposeHeaders: "mcp-session-id",
    },
    onerror: error => console.error("mizan_public_mcp_error", {
      name: error.name,
      message: error.message.slice(0, 200),
    }),
  });
  return handler.fetch(request);
}
