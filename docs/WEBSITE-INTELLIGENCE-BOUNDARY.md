# Website Intelligence integration boundary (Mizan Voice)

Status: **not implemented**. Voice has no Website Intelligence client, route,
scanner or report store, and this document does not claim otherwise.

## Ownership

Website Intelligence is an independently sellable capability of **Mizan AI
Hub** (https://github.com/momenrezk783-cpu/mizan-ai-hub). Mizan Voice remains an
independent product with its own runtime, data, security boundary and budget.
Voice must **not** implement a duplicate scanner, crawler, readiness engine,
WebMCP engine or reporting backend.

## Audited AI Hub state

As of the audit on 2026-12-12, AI Hub `main` contains:

- Public API discovery (`/openapi.json`, `/auth.md`, `/.well-known/api-catalog`)
  and AI-visibility documents for its own API Gate.
- Marketplace skill descriptions and the two native text tools
  (`text-stats`, `json-format`).
- A Managed MCP Gateway **skeleton**: metering and catalog exist, the runtime
  does not; its routes answer `501` and the service is `sellable: false`.

It contains **no Website Intelligence code, capability manifest, endpoint,
pricing unit or open issue**. Nothing in Voice can be integrated against it yet.

## Shared contract boundary

`Mizan-unified/contracts/shared-capability-v1.md` is the intended cross-product
boundary: a versioned capability manifest, identity from an authenticated
issuer, explicit availability states, connection ownership, receipts and a
sanitized Glass Box projection. It is a **draft reference predicate**, not a
live transport or authentication mechanism.

## Missing AI Hub contract (required before Voice work)

AI Hub must publish, at minimum:

1. A versioned `website-intelligence` capability manifest with its operations
   (for example scan request, report read, artifact read), availability states
   and tenant compatibility.
2. A tenant-scoped request contract with `requestId`/idempotency, correlation
   IDs and bounded input (public URL only).
3. A report contract preserving source URL, timestamps, evidence, readiness
   status and explicit `static_only` versus browser-verified results.
4. Artifact references compatible with `mizan.artifact-reference` v1.
5. A receipt contract (`succeeded`/`failed`/`uncertain`) and error semantics.
6. Authentication and authorization: server-side Hub credentials only, tenant
   and actor resolved from the authenticated issuer, no browser tokens.
7. A countable unit and pricing only if the capability is sold.

## Voice-side rules once the contract exists

- Credentials stay server-side; the tenant always comes from the signed session.
- One tenant's reports, website data and artifacts are never visible to another.
- Preserve source URLs, timestamps, evidence and readiness status verbatim.
- Static discovery is never presented as proof of browser execution.
- Glass Box records sanitized evidence only: requester, owning tenant, invoked
  capability, request/correlation IDs, result status and artifact references,
  plus errors, timeouts and authorization failures. No private reasoning,
  secrets or sensitive customer information.

## Explicit non-goals

No invented endpoints, authentication schemes or response fields. No fake
client that reports success. If the AI Hub API is absent, Voice shows the
capability as unavailable.

## Verification status

Implemented: no. Tested: no. Deployed: no. Externally verified: no.
