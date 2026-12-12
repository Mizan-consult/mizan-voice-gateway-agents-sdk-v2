# Artifacts / document delivery contract

Version 1. Contract string: `mizan.artifact-reference`. This document is the
interface between the artifacts backend and the frontend card/preview work.
Extend it additively; an incompatible change bumps `version` and the `art1_`
id prefix.

## Scope and truthfulness

- Tenant scope always comes from the signed session. There is no tenant
  override in any query or body.
- An artifact reference describes a file that actually exists and is
  retrievable through the authorized route below. Sources that are missing,
  oversized, unavailable or unauthorized are omitted - never replaced with a
  fabricated document, receipt or download.
- There is no second artifact store. References are derived on demand from
  records that already exist (approved owner-task results, stored assistant
  `## ` reports) and are already authorized for the signed-in user.

## Reference shape

```jsonc
{
  "contract": "mizan.artifact-reference",
  "version": 1,
  "id": "art1_<64 hex>",            // stable, tenant+source+checksum scoped
  "tenant_scope": "tenant-a",       // from the session only
  "customer_scope": { "kind": "tenant" },  // or { "kind": "customer", "ref": "..." }
  "kind": "report",                // report|document|receipt|transcript|audio|other
  "mime": "text/html; charset=utf-8",
  "title": "Redacted, single-line title",
  "size_bytes": 1234,
  "checksum": { "algorithm": "sha-256", "value": "<64 hex>" },
  "created_at": 1700000000,         // unix seconds
  "source": { "type": "task", "id": "owner-...", "label": "..." },  // task|subagent|tool
  "links": { "execution_id": "task:owner-...", "trace_id": null }, // join key with workspace/Glass Box
  "verification": { "status": "verified", "method": "content-sha256", "checked_at": 1700000000 },
  "retrieval": { "available": true, "href": "/api/client/artifacts/<id>/content", "method": "GET", "auth": "session", "cache": "no-store" },
  "preview": { "available": true, "mode": "sandboxed_html", "mime": "...", "href": "/api/client/artifacts/<id>/preview" },
  "delivery": { "supported": ["download", "email"], "email": true, "messaging": false, "note": "..." }
}
```

Id derivation: `sha256(JSON.stringify([contract, version, tenant, source.type,
source.id, checksum]))`, prefixed with `art1_`. Same content + source + tenant
=> same id; different tenant or content => different id. Ids are not guessable
across tenants and are not sequential.

Cross-contract links: `links.execution_id` is the same value as
`mizan.workspace.v1` `execution.id` and Glass Box `execution_id`. It is filled
only for `task`/`subagent` sources (`task:<id>`); a generic `tool` source has no
provable workspace kind and stays `null`. `trace_id` is null until a Glass Box
trace reference is recorded. Null means "not linked", never "unrelated".

## Routes (all require the session cookie)

| Method | Path | Returns |
|---|---|---|
| GET | `/api/client/artifacts?limit=&before=` | `{contract,version,tenant_scope,artifacts[],truncated,sources}` |
| GET | `/api/client/artifacts/<id>` | `{artifact, links}` |
| GET | `/api/client/artifacts/<id>/content` | the file, `Content-Disposition: attachment`, `no-store` |
| GET | `/api/client/artifacts/<id>/preview` | inline preview (`sandbox` CSP for HTML), `no-store` |
| GET | `/api/client/artifacts/<id>/card` | self-contained HTML card fragment |
| POST | `/api/client/artifacts/<id>/deliver` | `{artifact_id, delivery}` - body `{channel:"email", to, subject?}` |

- `limit` default 20, max 50. `before` is a `created_at` cursor (exclusive),
  history is newest first.
- Unknown ids, ids from another tenant and guessed ids all return the same
  `404 {"error":"Not found"}`. Do not distinguish them in the UI.
- `sources` is `{tasks, messages}` with values `available | not_authorized |
  unavailable` so the UI can state truthfully why history may be empty.
- A suspended tenant or failed membership recheck => `403`. Employees may
  reach the artifacts route but only see their own conversation scope.

## Retrieval and security

- Protected content is `private, no-store`. `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`.
- HTML is never executed in the privileged application origin: the download is
  an attachment; the preview carries `Content-Security-Policy: sandbox; ...;
  script-src 'none'` so it runs in an opaque origin even when embedded on the
  portal origin.

## Card contract (frontend)

`artifactCardHtml(reference)` in `src/lib/artifacts/card.ts` is a standalone
fragment: no external CSS, fonts, images or scripts. Stable data attributes:
`data-mizan-artifact`, `data-artifact-id`, `data-artifact-contract`,
`data-artifact-version`, `data-artifact-kind`, `data-artifact-checksum`.
Every control is a real link; unavailable actions render as status text, never
as dead buttons. Email delivery is an API action (`POST .../deliver`), not a
card control.

## Delivery semantics

- Email reuses the existing Zoho mail transport injected by the Worker. A
  mailer acceptance is reported as `state: "accepted"`, `provider_accepted:
  true`, `delivery_confirmed: false` - it is not proof of recipient delivery.
- `not_configured` (no mail transport) => `503`; provider rejection => `502`;
  advisory per-tenant hourly limit => `429` (`rate_limited`, retryable).
- Customer messaging channels (WhatsApp/Messenger/Telegram) are conversation
  reply APIs, not document transports, so `messaging` is `false`.
