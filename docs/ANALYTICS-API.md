# Analytics API v1

GET /api/admin/analytics (platform administrator) and GET /api/client/analytics (authenticated tenant owner). Tenant scope comes from the session. Supply period=7d, 30d or 90d (default 30d). Windows are rolling UTC intervals ending at generated_at. Times are ISO 8601 UTC. Responses are private and must not be cached.

| Field | JSON type | Meaning |
|---|---|---|
| period | string | Selected window |
| generated_at | string | Snapshot request time |
| metrics | object | Named measurements |
| series | object | Named arrays of observed UTC day buckets with day and value |
| breakdowns | object | Named arrays of category and value |
| sources | object | Named objects with available (boolean) and latest_at (timestamp or null) |

Each measurement has value (number or null), unit, status (confirmed, estimated or unavailable) and source. Missing groups and series are null. Empty arrays mean a successful query with no rows. Missing telemetry is null. Counts refer to recorded events. A source timestamp is the latest underlying observation where known. Clients must tolerate additional keys. Monetary metrics use EGP piasters. Operational metrics never include message text or customer identifiers. Platform economics are restricted to the admin route.

Invalid periods return 400, missing authentication 401, insufficient privileges 403 and unsupported methods 405.
