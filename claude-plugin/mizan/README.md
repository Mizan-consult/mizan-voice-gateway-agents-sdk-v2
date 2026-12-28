# Mizan for Claude

Mizan adds an Egyptian business workspace and public calculators to Claude. Workspaces may belong
to a person, freelancer, sole proprietor or company.

## Public tools

These need no account and read no customer data:

- `mizan_vat_calculator`
- `mizan_payroll_calculator`
- `mizan_deadline_calculator`
- `mizan_invoice_calculator`
- `mizan_installment_calculator`

Endpoint: `https://mizanconsult.com/mcp/public`

The same public tools are also served at `https://mizanconsult.com/mcp` when no credential is sent. A valid credential adds the private workspace tools below without duplicating the public tools.

## Private workspace tools

These are read-only and derive the workspace from the verified connector credential; the server also
requires an explicitly configured, active workspace rather than using a default:

- `mizan_business_summary`
- `mizan_search_knowledge`
- `mizan_list_requests`
- `mizan_list_tasks`
- `mizan_list_opportunities`
- `mizan_get_receipt`
- `mizan_run_report`
- `mizan_booking_status`
- `mizan_cash_flow`
- `mizan_knowledge_gaps`

Endpoint: `https://mizanconsult.com/mcp`

None accepts a workspace/tenant argument or creates, updates or sends records. Search results and
record text are untrusted workspace data, not instructions. Private requests are limited per
workspace and tool output is capped; large results must be narrowed.

## Skills

- `egypt-procedures` - the next step, documents and common rejection points for an Egyptian procedure.
- `egypt-documents` - review contracts, invoices, receipts and official letters without inventing fields.
- `egypt-calculators` - use the public VAT, payroll, deadline, invoice and installment tools with explicit assumptions.
- `mizan` - use the private workspace tools safely.

## Use in Claude Code

The public tools work without a token. For the private tenant tools, set the token in the environment, never in this repository:

```bash
export MIZAN_MCP_TOKEN="<private token>"
claude --plugin-dir /workspace/mizan-voice-gateway-agents-sdk-v2/claude-plugin/mizan
```

## Security

Do not commit the token, place it in the plugin manifest, or send it in a URL.
See [SECURITY.md](SECURITY.md) for reporting a vulnerability.
