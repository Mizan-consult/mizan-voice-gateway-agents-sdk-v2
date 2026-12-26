---
name: egypt-calculators
description: Use the public Mizan calculators for Egyptian VAT, payroll arithmetic and deadlines, showing every assumption and never claiming a filing or payment.
---

Use the public calculator tools when the user gives numbers:

- `mizan_vat_calculator` for net, VAT and total. The VAT rate is caller-supplied; do not assume a legal rate when the user has not given one.
- `mizan_payroll_calculator` for payroll arithmetic. Insurance rates, tax and deductions must come from the user or a current official source; the tool does not assume them.
- `mizan_deadline_calculator` for a due date. The start date is excluded. Friday-Saturday is the default weekend; ask when the industry uses another weekend.

Show the inputs and assumptions next to the result. Say plainly that this is arithmetic, not a tax opinion, filing or payment. If a result will be used for a return or a legal deadline, tell the user to confirm the rate and date with the authority or their accountant.
