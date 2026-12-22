import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { calculateDeadline, calculatePayroll, calculateVat } from "./public-calculators";

const memoryRate = new Map<string, number[]>();

function allowed(key: string, limit = 60): boolean {
  const now = Math.floor(Date.now() / 1000);
  const recent = (memoryRate.get(key) ?? []).filter(at => at > now - 3600);
  if (recent.length >= limit) {
    memoryRate.set(key, recent);
    return false;
  }
  recent.push(now);
  memoryRate.set(key, recent);
  return true;
}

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
    description: "Calculate net, VAT and total from an amount and a caller-supplied VAT rate. Arithmetic only; not a tax opinion or filing.",
    inputSchema: z.object({
      amount: z.number().min(0).max(1_000_000_000_000),
      vat_rate: z.number().min(0).max(100).default(14),
      amount_includes_vat: z.boolean().default(false),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ amount, vat_rate, amount_includes_vat }) => calculate(() =>
    calculateVat({ amount, vatRate: vat_rate, amountIncludesVat: amount_includes_vat })));

  server.registerTool("mizan_payroll_calculator", {
    title: "Mizan payroll calculator",
    description: "Preview payroll arithmetic from a gross salary and caller-supplied insurance rates, income tax and deductions. Does not assume legal rates, file returns or move money.",
    inputSchema: z.object({
      gross_salary: z.number().min(0).max(1_000_000_000),
      employee_insurance_rate: z.number().min(0).max(100).default(0),
      employer_insurance_rate: z.number().min(0).max(100).default(0),
      income_tax: z.number().min(0).max(1_000_000_000).default(0),
      other_deductions: z.number().min(0).max(1_000_000_000).default(0),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ gross_salary, employee_insurance_rate, employer_insurance_rate, income_tax, other_deductions }) => calculate(() =>
    calculatePayroll({
      grossSalary: gross_salary,
      employeeInsuranceRate: employee_insurance_rate,
      employerInsuranceRate: employer_insurance_rate,
      incomeTax: income_tax,
      otherDeductions: other_deductions,
    })));

  server.registerTool("mizan_deadline_calculator", {
    title: "Mizan deadline calculator",
    description: "Add calendar or business days to a date. The Egyptian Friday-Saturday weekend is optional; the start date is not counted.",
    inputSchema: z.object({
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
      days: z.number().int().min(0).max(3650),
      business_days: z.boolean().default(false),
      weekend: z.enum(["fri-sat", "sat-sun"]).default("fri-sat"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ start_date, days, business_days, weekend }) => calculate(() =>
    calculateDeadline({ startDate: start_date, days, businessDays: business_days, weekend })));
}

export function createPublicServer(): McpServer {
  const server = new McpServer({ name: "mizan-public", version: "0.1.0" });
  registerPublicTools(server);
  return server;
}

function jsonError(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

export async function publicMcpApi(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp/public") return null;

  const client = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!allowed(client)) return jsonError(429, "Rate limit reached", { "Retry-After": "3600" });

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
