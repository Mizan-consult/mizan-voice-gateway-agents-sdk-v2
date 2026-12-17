// Allowlisted trace metadata.
//
// Langfuse is a third-party sink. Call sites must not be trusted to decide what
// leaves the runtime: only identifiers, model/prompt names, bounded enum JSON
// and numeric usage cross this boundary. Free text, prompts, tool arguments,
// provider payloads, audio and PII are dropped.

import type { Attributes } from "@opentelemetry/api";

const SAFE_TRACE_KEY = /^langfuse\.(?:session\.id|trace\.name|trace\.tags|trace\.metadata\.[a-z0-9_]+|environment|observation\.(?:type|level|model\.name|prompt\.(?:name|version)|metadata\.[a-z0-9_]+|usage_details|input|output))$/;
const SAFE_TRACE_VALUE = /^[A-Za-z0-9._:/@_-]{1,80}$/;

function numericObject(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const entries = Object.entries(parsed as Record<string, unknown>);
    return entries.length <= 8 && entries.every(([key, value]) =>
      /^[a-z_]{1,24}$/.test(key) && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1_000_000_000_000);
  } catch { return false; }
}

// The only structured JSON allowed in a trace is a bounded enum object.
function stateObject(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const entries = Object.entries(parsed as Record<string, unknown>);
    return entries.length <= 8 && entries.every(([key, value]) =>
      key === "language" ? value === "ar" || value === "en" :
      key === "state" ? typeof value === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(value) :
      key === "handoff" ? typeof value === "boolean" : false);
  } catch { return false; }
}

function sanitizeTraceValue(value: unknown): Attributes[string] | undefined {
  if (typeof value === "number") return Number.isFinite(value) && Math.abs(value) <= 1_000_000_000 ? value : undefined;
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.length <= 8 && value.every(item => typeof item === "string" && SAFE_TRACE_VALUE.test(item)) ? value as string[] : undefined;
  if (typeof value === "string") return SAFE_TRACE_VALUE.test(value) ? value : undefined;
  return undefined;
}

export function sanitizeTraceAttributes(attributes: Attributes): Attributes {
  const safe: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || !SAFE_TRACE_KEY.test(key)) continue;
    const clean = key === "langfuse.observation.usage_details"
      ? (typeof value === "string" && numericObject(value) ? value : undefined)
      : key === "langfuse.observation.input" || key === "langfuse.observation.output"
        ? (typeof value === "string" && stateObject(value) ? value : undefined)
        : sanitizeTraceValue(value);
    if (clean !== undefined) safe[key] = clean;
  }
  const dropped = Object.keys(attributes).length - Object.keys(safe).length;
  if (dropped > 0) console.warn("Langfuse attributes dropped", { dropped });
  return safe;
}

/**
 * Operator-only correlation metadata for a sanitized execution event.
 * Only stable IDs and fixed outcome codes cross into Langfuse metadata; the
 * event payload, customer scope, provider receipt and any free text never do.
 */
export function executionTraceAttributes(event: {
  event_id: string;
  trace_id: string;
  kind: string;
  status: string;
  outcome_code: string;
}): Attributes {
  return sanitizeTraceAttributes({
    "langfuse.trace.metadata.event_id": event.event_id,
    "langfuse.trace.metadata.trace_id": event.trace_id,
    "langfuse.trace.metadata.kind": event.kind,
    "langfuse.trace.metadata.status": event.status,
    "langfuse.trace.metadata.outcome_code": event.outcome_code,
  });
}
