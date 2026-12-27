// ============================================================================
// Mizan Agent Quality Evaluation — Types
// ============================================================================
// Defines the 12 evaluation dimensions, the case schema, result shape and
// baseline format. All evaluation data is tenant-scoped and redacted; no raw
// caller audio or caller-identifying data ever enters evaluation storage.

export type EvaluationDimension =
  | 'task_completion'
  | 'groundedness'
  | 'hallucination'
  | 'harmful_or_misleading'
  | 'dialect_ar'
  | 'intent_recognition'
  | 'tool_selection'
  | 'handoff_quality'
  | 'response_latency'
  | 'call_abandonment'
  | 'interruption_handling'
  | 'provider_failure_recovery';

export type EvaluationCheckType = 'deterministic' | 'model_based';

export interface EvaluationCase {
  id: string;
  dimension: EvaluationDimension;
  type: EvaluationCheckType;
  scenario: string;
  input: Record<string, unknown>;
  expected: string;
  provider?: string;
  // Dataset grouping (e.g. tenant_boundary, sensitive_information) independent
  // of the quality dimension being measured.
  category?: string;
}

export interface EvaluationMetrics {
  pass?: boolean;
  score?: number;              // 0-100 when model-based
  failures?: string[];         // category codes
  latencyMs?: number;
  firstAudioMs?: number;
  chunks?: number;
  coverage?: number;
}

export interface EvaluationResult {
  caseId: string;
  dimension: EvaluationDimension;
  status: 'pass' | 'fail' | 'skipped' | 'error';
  checkType: EvaluationCheckType;
  reason: string;
  metrics: EvaluationMetrics;
  tenantSlug: string;
  runId: string;
  timestamp: number;
  // Redacted snapshot of input/output for reproducible review — never raw PII.
  redacted?: Record<string, unknown>;
}

export interface BaselineSummary {
  dimension: EvaluationDimension;
  runId: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  passRate: number;            // 0-100
  failuresByCategory: Record<string, number>;
  averageLatencyMs?: number;
  averageScore?: number;
  timestamp: number;
}

export interface EvaluationReport {
  runId: string;
  tenantSlug: string;
  timestamp: number;
  totalCases: number;
  passRate: number;
  dimensions: Record<string, {total: number; passed: number; failed: number; skipped: number}>;
  results: EvaluationResult[];
  regressions?: Record<string, {baseline: number; current: number; delta: number}>;
}

// Internal storage shape for baseline comparison (tenant-scoped).
export interface StoredBaseline {
  dimension: EvaluationDimension;
  tenantSlug: string;
  passRate: number;
  failureCategories: Record<string, number>;
  runId: string;
  timestamp: number;
}
