// Read-only execution usage summary.
//
// Values come only from authoritative numeric columns. This is not a billing
// source: no prices, invoice claims or estimated costs are produced. Every
// metric states whether it is stored/confirmed, estimated (for example an
// unsettled reservation) or unavailable because its source could not be read.

import type { SessionUser } from './auth';
import { glassboxTenantScope } from './glassbox-execution';

export const USAGE_SCHEMA_VERSION = 'glassbox.usage.v1' as const;
export const USAGE_PERIODS = ['7d', '30d', '90d'] as const;
export type UsagePeriod = typeof USAGE_PERIODS[number];
export type UsageMetricStatus = 'confirmed' | 'estimated' | 'unavailable';

export interface UsageMetric {
  value: number | null;
  unit: 'count' | 'seconds' | 'milliseconds';
  status: UsageMetricStatus;
  source: string;
  basis?: string;
}

export interface UsageSummary {
  schema_version: typeof USAGE_SCHEMA_VERSION;
  tenant_scope: string;
  generated_at: string;
  period: { code: UsagePeriod; start: number; end: number };
  source_status: Record<string, 'available' | 'unavailable'>;
  metrics: Record<string, UsageMetric>;
  notes: string[];
}

const days = (period: UsagePeriod): number => period === '7d' ? 7 : period === '90d' ? 90 : 30;
const finite = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const METRIC_CODE = /^[a-z][a-z0-9_]{0,31}$/;

export async function usageSummary(
  env: { DB: D1Database },
  user: SessionUser,
  admin: boolean,
  requestedTenant: string | null,
  period: UsagePeriod = '30d',
): Promise<UsageSummary | null> {
  const tenant = await glassboxTenantScope(env.DB, user, admin, requestedTenant);
  if (!tenant) return null;
  const end = Math.floor(Date.now() / 1000);
  const start = end - days(period) * 86400;
  const source_status: UsageSummary['source_status'] = {};
  const metrics: Record<string, UsageMetric> = {};

  async function read(source: string, sql: string, ...args: Array<string | number>) {
    try {
      const rows = (await env.DB.prepare(sql).bind(...args).all<Record<string, unknown>>()).results;
      source_status[source] = 'available';
      return rows;
    } catch {
      source_status[source] = 'unavailable';
      return null;
    }
  }

  const calls = await read('calls', `SELECT COUNT(*) AS calls,
    COALESCE(SUM(CASE WHEN ended_at IS NOT NULL AND ended_at>=started_at THEN ended_at-started_at END),0) AS seconds
    FROM call_sessions WHERE tenant_slug=? AND started_at BETWEEN ? AND ?`, tenant, start, end);
  if (calls) {
    const row = calls[0] ?? {};
    metrics.calls = { value: finite(Number(row.calls)), unit: 'count', status: 'confirmed', source: 'call_sessions' };
    metrics.call_seconds = {
      value: finite(Number(row.seconds)), unit: 'seconds', status: 'confirmed', source: 'call_sessions',
      basis: 'server_session_seconds_not_carrier_billable',
    };
  } else {
    for (const key of ['calls', 'call_seconds']) metrics[key] = { value: null, unit: key === 'calls' ? 'count' : 'seconds', status: 'unavailable', source: 'call_sessions' };
  }

  const audio = await read('audio', `SELECT COUNT(*) AS samples, AVG(latency_ms) AS avg_first_audio_ms
    FROM voice_audio_measurements WHERE tenant_slug=? AND created_at BETWEEN ? AND ? AND latency_ms BETWEEN 0 AND 120000`, tenant, start, end);
  if (audio) {
    const row = audio[0] ?? {};
    metrics.first_audio_samples = { value: finite(Number(row.samples)), unit: 'count', status: 'confirmed', source: 'voice_audio_measurements' };
    const avg = row.avg_first_audio_ms;
    metrics.avg_first_audio_ms = avg === null || avg === undefined
      ? { value: null, unit: 'milliseconds', status: 'unavailable', source: 'voice_audio_measurements' }
      : { value: finite(Number(avg)), unit: 'milliseconds', status: 'confirmed', source: 'voice_audio_measurements' };
  } else {
    metrics.first_audio_samples = { value: null, unit: 'count', status: 'unavailable', source: 'voice_audio_measurements' };
    metrics.avg_first_audio_ms = { value: null, unit: 'milliseconds', status: 'unavailable', source: 'voice_audio_measurements' };
  }

  const usage = await read('tenant_usage', `SELECT metric, SUM(value) AS value FROM tenant_usage
    WHERE tenant_slug=? AND recorded_at BETWEEN ? AND ? GROUP BY metric ORDER BY metric LIMIT 64`, tenant, start, end);
  if (usage) {
    for (const row of usage) {
      if (typeof row.metric !== 'string' || !METRIC_CODE.test(row.metric)) continue;
      metrics['tenant_usage.' + row.metric] = { value: finite(Number(row.value)), unit: 'count', status: 'confirmed', source: 'tenant_usage' };
    }
  }

  const reservations = await read('usage_reservations', `SELECT COUNT(*) AS reservations,
    COALESCE(SUM(CASE WHEN used_seconds IS NOT NULL THEN used_seconds ELSE 0 END),0) AS used_seconds,
    COALESCE(SUM(CASE WHEN used_seconds IS NULL THEN reserved_seconds ELSE 0 END),0) AS unsettled_reserved_seconds
    FROM usage_reservations WHERE tenant_slug=? AND admitted_at BETWEEN ? AND ?`, tenant, start, end);
  if (reservations) {
    const row = reservations[0] ?? {};
    metrics.voice_seconds_settled = { value: finite(Number(row.used_seconds)), unit: 'seconds', status: 'confirmed', source: 'usage_reservations' };
    metrics.voice_seconds_unsettled_reserved = { value: finite(Number(row.unsettled_reserved_seconds)), unit: 'seconds', status: 'estimated', source: 'usage_reservations' };
  } else {
    metrics.voice_seconds_settled = { value: null, unit: 'seconds', status: 'unavailable', source: 'usage_reservations' };
    metrics.voice_seconds_unsettled_reserved = { value: null, unit: 'seconds', status: 'unavailable', source: 'usage_reservations' };
  }

  return {
    schema_version: USAGE_SCHEMA_VERSION,
    tenant_scope: tenant,
    generated_at: new Date().toISOString(),
    period: { code: period, start, end },
    source_status,
    metrics,
    notes: [
      'Stored counters and server-session durations are not invoices and not carrier-billed durations.',
      'Unsettled reservations are estimates until the source settles used_seconds.',
      'Unavailable means the source could not be read; it is not zero.',
    ],
  };
}
