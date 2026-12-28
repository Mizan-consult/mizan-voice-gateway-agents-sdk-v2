---
name: egypt-calculators
description: Use the public Mizan calculators for Egyptian VAT, payroll arithmetic, deadlines, invoices and installments, showing every assumption and never claiming a filing, payment or loan offer.
---

Use the public calculator tools when the user gives numbers:

- `mizan_vat_calculator` for net, VAT and total. The VAT rate is caller-supplied; do not assume a legal rate when the user has not given one.
- `mizan_payroll_calculator` for payroll arithmetic. Insurance rates, tax and deductions must come from the user or a current official source; omitted inputs are zero assumptions, not statutory rates.
- `mizan_deadline_calculator` for a due date. The start date is excluded. Friday-Saturday is the default weekend; ask when the industry uses another weekend. Public holidays and exceptional closures are not included.
- `mizan_invoice_calculator` for line totals, subtotal, caller-supplied VAT and invoice total. It is not a legal invoice or tax determination.
- `mizan_installment_calculator` for monthly installment arithmetic using a caller-supplied annual rate and a flat or declining-balance method. It is not a loan offer, approval or financial advice.

Show the inputs and assumptions next to the result. Say plainly that this is arithmetic, not a tax opinion, filing, payment or loan offer. If a result will be used for a return, a legal deadline or a financial decision, tell the user to confirm the rate and date with the authority or their accountant.
