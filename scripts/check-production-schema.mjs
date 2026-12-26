import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';

const root = resolve(import.meta.dirname,'..');
const wrangler = resolve(root,'node_modules/wrangler/bin/wrangler.js');
const tables = [
  'call_contact_details(tenant_slug, session_id, details_enc, updated_at)',
  'quote_requests(id, request_key, details_enc, status, created_at, updated_at)',
  'quote_intake_limits(rate_key, hits, reset_at, last_request)',
  'call_operations(session_id, tenant_slug, revision)',
  'usage_reservations(session_id, started_at, admitted_at)',
  'tenant_billing(tenant_slug, monthly_seconds, max_call_seconds)',
  'weekly_reports(tenant_slug)',
  'calendar_integrations(tenant_slug)',
  'booking_operations(tenant_slug)',
  'knowledge_versions(tenant_slug)',
  'knowledge_gaps(tenant_slug)',
  'zoho_integrations(tenant_slug, service, secret_enc, revision)',
  'zoho_oauth_states_v2(state_hash, tenant_slug, actor_id, session_hash, client_hash, expires_at)',
  'zoho_exports(tenant_slug, service, session_id, status, external_id)',
  'zoho_calendar_backup(tenant_slug)',
  'learning_observation_events(tenant_slug, evaluator_version)',
  'learning_observation_candidates(tenant_slug, evaluator_version, fingerprint)',
  'learning_observation_reviews(tenant_slug, evaluator_version, fingerprint, revision)',
];

if(!existsSync(wrangler)) {
  console.error('Install dependencies before running production schema readiness.');
  process.exit(2);
}

const queries = tables.map(tableAndColumns => {
  const table = tableAndColumns.slice(0,tableAndColumns.indexOf('('));
  const columns = tableAndColumns.slice(tableAndColumns.indexOf('(')+1,-1).split(',').map(value => value.trim());
  return `SELECT ${columns.join(',')} FROM ${table} LIMIT 0`;
}).join('; ');

const result = spawnSync(process.execPath,[wrangler,'d1','execute','mizan-portal-db','--remote','--command',queries],{
  cwd:root,
  stdio:'inherit',
  env:{...process.env,WRANGLER_SEND_METRICS:'false'},
});
process.exit(result.status ?? 2);
