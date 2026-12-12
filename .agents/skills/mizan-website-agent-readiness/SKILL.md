---
name: mizan-website-agent-readiness
description: Audit a public website's AI-agent readiness (crawler access, machine-readable docs, MCP/WebMCP discovery) and prepare authorized remediation. Use for Website Intelligence, AI crawler readiness, llms.txt, Schema.org, API catalog or WebMCP work.
---

Follow AGENTS.md. Website Intelligence is an AI Hub capability; do not build a duplicate
scanner, crawler, readiness engine, WebMCP engine or report backend in Voice. See
docs/WEBSITE-INTELLIGENCE-BOUNDARY.md.

## Authorization boundary

Inspection, findings and recommendations are the default. Changing a customer's website,
repository, DNS, or Cloudflare settings requires explicit owner authorization, and GitHub
writes require a separately authorized repository connection. Never overwrite customer
content, never merge or deploy automatically.

## Safe discovery

Only public HTTPS resources, with the existing SSRF rules: reject credentials in the URL,
non-default ports, query/hash tricks, private/reserved IPv4, DNS rebinding, and unsafe
redirects. Re-validate every redirect. Never send customer data to a third party.

Check, in order, and record what actually exists:

- robots.txt, sitemap.xml and crawler/content-signal policy.
- Markdown negotiation and canonical/Link headers.
- llms.txt and Schema.org structured data.
- API documentation, OpenAPI, API catalog, and Auth.md.
- A2A agent card, skills index, MCP server card and WebMCP declarations.
- Commerce discovery resources only when the merchant owns the checkout.

## Findings

Every finding carries: finding ID, evidence (URL, timestamp, observed value), severity,
explanation, recommended fix, verification method and status. Use explicit evidence states:
`verified_static`, `static_only`, `browser_unavailable`, `unsupported`. Never report an
assumption as a finding, and never treat static HTML discovery as proof of browser execution.

## Browser verification

HTTP-first. A browser is only for JavaScript-rendered pages, screenshots and real WebMCP tool
execution. If no verified browser runtime is available, say so; do not install a duplicate
browser before a demonstrated gap. Reuse the existing Termux browser node (Obscura) when the
owner runs it; the Android Guest Browser is a verification surface, not a product runtime.
Zoho Catalyst must not be assumed capable of hosting Chromium before AppSail limits are tested.

## Deliverables

- Ready-to-use files, patches, CLI instructions or an authorized GitHub PR for remediation.
- Never generate fake endpoints or advertise capabilities that do not exist.
- Reports are artifacts under the mizan.artifact-reference contract, tenant-scoped and
  retrievable only by the authorized tenant; never expose another tenant's report.
- Glass Box evidence: requester, tenant, invoked capability, request/correlation IDs, status,
  artifact references, and errors/timeouts/authorization failures. No private reasoning,
  secrets or sensitive customer information.
