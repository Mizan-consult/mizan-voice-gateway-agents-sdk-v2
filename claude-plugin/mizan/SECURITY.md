# Security

Report suspected vulnerabilities privately to `info@mizanconsult.com` with the
subject `Mizan MCP security`. Do not include live API keys, bearer tokens or
customer data.

The private MCP connector is read-only and tenant-scoped. It does not expose
credentials, payments, outbound messaging or audio generation.

The public MCP endpoint is authless by design and only performs VAT, payroll and
deadline arithmetic on caller-supplied values. It has no tenant data or D1 access.
