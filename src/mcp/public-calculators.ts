const roundMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

function finiteNumber(value: number, name: string, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

export function calculateVat(input: {
  amount: number;
  vatRate: number;
  amountIncludesVat: boolean;
}) {
  const amount = finiteNumber(input.amount, "amount", 0, 1_000_000_000_000);
  const vatRate = finiteNumber(input.vatRate, "vat_rate", 0, 100);
  const rate = vatRate / 100;
  if (input.amountIncludesVat) {
    const net = amount / (1 + rate);
    const vat = amount - net;
    return {
      amount_includes_vat: true,
      vat_rate: vatRate,
      net: roundMoney(net),
      vat: roundMoney(vat),
      total: roundMoney(amount),
    };
  }
  const vat = amount * rate;
  return {
    amount_includes_vat: false,
    vat_rate: vatRate,
    net: roundMoney(amount),
    vat: roundMoney(vat),
    total: roundMoney(amount + vat),
  };
}

export function calculatePayroll(input: {
  grossSalary: number;
  employeeInsuranceRate?: number;
  employerInsuranceRate?: number;
  incomeTax?: number;
  otherDeductions?: number;
}) {
  const gross = finiteNumber(input.grossSalary, "gross_salary", 0, 1_000_000_000);
  const employeeRate = finiteNumber(input.employeeInsuranceRate ?? 0, "employee_insurance_rate", 0, 100);
  const employerRate = finiteNumber(input.employerInsuranceRate ?? 0, "employer_insurance_rate", 0, 100);
  const incomeTax = finiteNumber(input.incomeTax ?? 0, "income_tax", 0, 1_000_000_000);
  const otherDeductions = finiteNumber(input.otherDeductions ?? 0, "other_deductions", 0, 1_000_000_000);
  const employeeInsurance = gross * employeeRate / 100;
  const employerInsurance = gross * employerRate / 100;
  return {
    gross_salary: roundMoney(gross),
    employee_insurance_rate: employeeRate,
    employee_insurance: roundMoney(employeeInsurance),
    income_tax: roundMoney(incomeTax),
    other_deductions: roundMoney(otherDeductions),
    net_salary: roundMoney(gross - employeeInsurance - incomeTax - otherDeductions),
    employer_insurance_rate: employerRate,
    employer_insurance: roundMoney(employerInsurance),
    employer_cost: roundMoney(gross + employerInsurance),
  };
}

export function calculateInvoice(input: {
  items: Array<{ quantity: number; unitPrice: number; discount?: number }>;
  vatRate: number;
}) {
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) {
    throw new Error("items must contain between 1 and 100 lines");
  }
  const vatRate = finiteNumber(input.vatRate, "vat_rate", 0, 100);
  const lines = input.items.map((item, index) => {
    const quantity = finiteNumber(item.quantity, `items[${index}].quantity`, 0, 1_000_000);
    const unitPrice = finiteNumber(item.unitPrice, `items[${index}].unit_price`, 0, 1_000_000_000_000);
    const gross = quantity * unitPrice;
    const discount = finiteNumber(item.discount ?? 0, `items[${index}].discount`, 0, 1_000_000_000_000);
    if (discount > gross + 1e-6) throw new Error(`items[${index}].discount cannot exceed the line total`);
    return {
      line: index + 1,
      quantity,
      unit_price: roundMoney(unitPrice),
      discount: roundMoney(discount),
      line_total: roundMoney(gross - discount),
    };
  });
  const subtotal = roundMoney(lines.reduce((total, line) => total + line.line_total, 0));
  const vat = roundMoney(subtotal * vatRate / 100);
  return {
    line_count: lines.length,
    lines,
    subtotal,
    vat_rate: vatRate,
    vat,
    total: roundMoney(subtotal + vat),
  };
}

export function calculateInstallment(input: {
  principal: number;
  downPayment?: number;
  months: number;
  annualRate: number;
  method?: "flat" | "declining";
}) {
  const principal = finiteNumber(input.principal, "principal", 0, 1_000_000_000_000);
  const downPayment = finiteNumber(input.downPayment ?? 0, "down_payment", 0, principal);
  if (!Number.isInteger(input.months) || input.months < 1 || input.months > 600) {
    throw new Error("months must be an integer between 1 and 600");
  }
  const annualRate = finiteNumber(input.annualRate, "annual_rate", 0, 100);
  const method = input.method ?? "flat";
  if (method !== "flat" && method !== "declining") throw new Error("method must be flat or declining");
  const financed = roundMoney(principal - downPayment);
  const monthlyRate = annualRate / 100 / 12;
  let monthlyPayment: number;
  let totalFinancedPayments: number;
  if (method === "flat") {
    const charge = roundMoney(financed * annualRate / 100 * input.months / 12);
    totalFinancedPayments = roundMoney(financed + charge);
    monthlyPayment = roundMoney(totalFinancedPayments / input.months);
  } else if (monthlyRate === 0) {
    monthlyPayment = roundMoney(financed / input.months);
    totalFinancedPayments = roundMoney(monthlyPayment * input.months);
  } else {
    const factor = Math.pow(1 + monthlyRate, input.months);
    monthlyPayment = roundMoney(financed * monthlyRate * factor / (factor - 1));
    totalFinancedPayments = roundMoney(monthlyPayment * input.months);
  }
  return {
    principal: roundMoney(principal),
    down_payment: roundMoney(downPayment),
    financed_amount: financed,
    annual_rate: annualRate,
    months: input.months,
    method,
    monthly_payment: monthlyPayment,
    total_financed_payments: totalFinancedPayments,
    total_finance_charge: roundMoney(totalFinancedPayments - financed),
    total_out_of_pocket: roundMoney(downPayment + totalFinancedPayments),
  };
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

function parseDate(value: string): Date {
  const match = DATE.exec(value);
  if (!match) throw new Error("start_date must be YYYY-MM-DD");
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.toISOString().slice(0, 10) !== value) throw new Error("start_date is not a real date");
  return date;
}

export function calculateDeadline(input: {
  startDate: string;
  days: number;
  businessDays?: boolean;
  weekend?: "fri-sat" | "sat-sun";
}) {
  const start = parseDate(input.startDate);
  if (!Number.isInteger(input.days) || input.days < 0 || input.days > 3650) {
    throw new Error("days must be an integer between 0 and 3650");
  }
  const businessDays = input.businessDays ?? false;
  const weekend = input.weekend ?? "fri-sat";
  const weekendDays = weekend === "sat-sun" ? new Set([6, 0]) : new Set([5, 6]);
  const cursor = new Date(start.getTime());
  let remaining = input.days;
  let calendarDays = 0;
  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    calendarDays += 1;
    if (!businessDays || !weekendDays.has(cursor.getUTCDay())) remaining -= 1;
  }
  return {
    start_date: input.startDate,
    start_date_excluded: true,
    days_added: input.days,
    business_days: businessDays,
    weekend: businessDays ? weekend : null,
    calendar_days_elapsed: calendarDays,
    due_date: cursor.toISOString().slice(0, 10),
  };
}
