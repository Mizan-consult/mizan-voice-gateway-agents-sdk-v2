-- Read-only schema inventory. Never apply migrations from this check.
-- Run against the target database, e.g. wrangler d1 execute mizan-portal-db --remote --file=./scripts/backend-readiness.sql
WITH expected(migration_file, object_type, object_name) AS (VALUES
 ('migration-020.sql','table','glassbox_operation_events'),
 ('migration-020.sql','index','glassbox_interaction'),
 ('migration-020.sql','index','glassbox_retention'),
 ('migration-021.sql','table','zoho_owner_scopes'),
 ('migration-021.sql','table','owner_business_actions'),
 ('migration-021.sql','index','owner_business_actions_scope'),
 ('recordings migration (PR #111)','table','glassbox_recordings'),
 ('recordings migration (PR #111)','index','glassbox_recording_expiry'),
 ('provider receipt dependency','table','zoho_exports')
)
SELECT e.migration_file,e.object_type,e.object_name,
 CASE WHEN s.name IS NULL THEN 'missing' ELSE 'present' END AS status
 FROM expected e LEFT JOIN sqlite_master s ON s.name=e.object_name AND s.type=e.object_type
 ORDER BY e.migration_file,e.object_type,e.object_name;
