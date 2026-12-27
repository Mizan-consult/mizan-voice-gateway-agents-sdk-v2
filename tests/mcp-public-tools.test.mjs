import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateDeadline, calculatePayroll, calculateVat} from '../src/mcp/public-calculators.ts';

test('VAT is calculated exclusive and inclusive', () => {
  assert.deepEqual(calculateVat({amount: 1000, vatRate: 14, amountIncludesVat: false}), {
    amount_includes_vat: false, vat_rate: 14, net: 1000, vat: 140, total: 1140,
  });
  assert.deepEqual(calculateVat({amount: 1140, vatRate: 14, amountIncludesVat: true}), {
    amount_includes_vat: true, vat_rate: 14, net: 1000, vat: 140, total: 1140,
  });
  assert.throws(() => calculateVat({amount: 100, vatRate: 101, amountIncludesVat: false}), /vat_rate/u);
});

test('payroll arithmetic uses only caller-supplied rates', () => {
  assert.deepEqual(calculatePayroll({
    grossSalary: 10000, employeeInsuranceRate: 11, employerInsuranceRate: 18.75,
    incomeTax: 500, otherDeductions: 100,
  }), {
    gross_salary: 10000,
    employee_insurance_rate: 11,
    employee_insurance: 1100,
    income_tax: 500,
    other_deductions: 100,
    net_salary: 8300,
    employer_insurance_rate: 18.75,
    employer_insurance: 1875,
    employer_cost: 11875,
  });
  assert.equal(calculatePayroll({grossSalary: 1000}).net_salary, 1000);
});

test('deadlines count calendar or business days with the Egyptian weekend', () => {
  assert.deepEqual(calculateDeadline({startDate: '2026-12-22', days: 10}), {
    start_date: '2026-12-22', start_date_excluded: true, days_added: 10,
    business_days: false, weekend: null, calendar_days_elapsed: 10, due_date: '2027-01-01',
  });
  assert.deepEqual(calculateDeadline({startDate: '2026-12-22', days: 10, businessDays: true}), {
    start_date: '2026-12-22', start_date_excluded: true, days_added: 10,
    business_days: true, weekend: 'fri-sat', calendar_days_elapsed: 14, due_date: '2027-01-05',
  });
  assert.throws(() => calculateDeadline({startDate: '2026-02-30', days: 1}), /real date/u);
});
