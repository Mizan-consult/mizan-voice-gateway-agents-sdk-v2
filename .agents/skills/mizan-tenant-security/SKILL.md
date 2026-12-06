---
name: mizan-tenant-security
description: Verify Mizan multi-tenant authorization, secure data workflows, integration state, privacy, and regression evidence. Use for API, D1, customer, booking, device, auth and settings work.
---

Treat the signed server session or authenticated device identity as the tenant source; never trust a body/query tenant override. Explicitly recheck current membership, role, suspended state, and tenant allowlist where appropriate. Scope every read/write/join/queue/cache/DO lookup to the authorized tenant and resource; deny direct resource-ID guessing. Preserve same-origin protection, request limits, encryption and no-store secret responses. Audit public, employee, tenant-admin and platform-admin paths separately.

Use synthetic tenants A and B, admin and employee fixtures, and inactive/suspended cases. Assert A cannot read/write B's contacts, calls, requests, knowledge, integration config, billing, device credentials, events or reports. Check role, stale session, cross-origin writes, replay, rotation, concurrency, and duplicate actions. Never send real customer data to third-party test providers.

Booking: distinguish inquiry, explicit request, durable local pending, provider-confirmed and reconciliation required. Repeat turns/retries must not create duplicate bookings. Missing Zoho auth must not stop local records; don't retry ambiguous external submissions blindly. Preserve private-contact consent and PII boundaries. Cellular gateway does not imply direct transfer or spoken contact capture. Show truthful status.

Before changing schema or provider contracts, inspect current migrations and code. Prefer existing registry and stable interfaces. No blanket permission expansion, auth replacement, destructive migrations, new paid service, secret disclosure or production tests with live PII. Use local SQLite and mocked provider tests; separately document any live acceptance gap.
