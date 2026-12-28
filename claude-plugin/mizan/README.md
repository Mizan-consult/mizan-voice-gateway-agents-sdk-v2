# Mizan for Claude

Mizan adds an Egyptian-business workspace and public calculators to Claude.

## Public tools

These need no account and read no customer data:

- `mizan_vat_calculator`
- `mizan_payroll_calculator`
- `mizan_deadline_calculator`

Endpoint: `https://mizanconsult.com/mcp/public`

The same public tools are also served at `https://mizanconsult.com/mcp` when no credential is sent. A valid credential adds the tenant tools below.

## Private tenant tools

These are read-only and derive the tenant from the connector credential:

- `mizan_business_summary`
- `mizan_search_knowledge`
- `mizan_list_requests`
- `mizan_list_tasks`
- `mizan_run_report`
- `mizan_booking_status`
- `mizan_cash_flow`
- `mizan_knowledge_gaps`

Endpoint: `https://mizanconsult.com/mcp`

None accepts a tenant argument or creates, updates or sends records.

## Skills

- `egypt-procedures` - the next step, documents and common rejection points for an Egyptian procedure.
- `egypt-documents` - review contracts, invoices, receipts and official letters without inventing fields.
- `egypt-calculators` - use the public VAT, payroll and deadline tools with explicit assumptions.
- `mizan` - use the private tenant tools safely.

## Use in Claude Code

The public tools work without a token. For the private tenant tools, set the token in the environment, never in this repository:

```bash
export MIZAN_MCP_TOKEN="<private token>"
claude --plugin-dir /workspace/mizan-voice-gateway-agents-sdk-v2/claude-plugin/mizan
```

## Security

Do not commit the token, place it in the plugin manifest, or send it in a URL.
See [SECURITY.md](SECURITY.md) for reporting a vulnerability.
