import { validateLearning } from './conversation-manager/evaluator';
import type { LearningEvaluation } from './conversation-manager/db';
import type { LearningPolicy } from './learning-policy';

const evaluatorVersion = 'post-call-v1';

// Versioned review suggestions. Only the signal type and confidence may come
// from an evaluation. Names, quoted dialogue, factual claims and rationale stay out.
const reviewRules = {
  dialect: 'راجع صياغة الرد وخلي الكلمات والتراكيب عامية مصرية طبيعية.',
  flow: 'راجع انتقال المساعد بين الأسئلة وحافظ على ترتيب المحادثة.',
  phrasing: 'راجع الرد واختر صياغة واضحة ومختصرة تناسب المكالمة.',
  ordering: 'اجمع البيانات المطلوبة خطوة خطوة قبل الانتقال للخطوة التالية.',
  pacing: 'خلي الردود قصيرة وسيب مساحة للمتصل يكمل كلامه.',
  recovery: 'لو الطلب مش واضح اسأل سؤال توضيحي قصير يرتبط بآخر نقطة.',
  confirmation: 'راجع تفاصيل الطلب مع المتصل قبل تأكيد أي خطوة تنفيذية.',
  intent_detection: 'اسأل سؤال توضيحي قصير لو فيه أكتر من تفسير لطلب المتصل.',
} as const;

type ObservationCategory = keyof typeof reviewRules;
type ObservationSignal = [category: ObservationCategory, confidence: number];

export interface LearningObservationMessage {
  type: 'observe_learning';
  tenantSlug: string;
  sessionId: string;
  evaluatorVersion: string;
}

interface ObservationEnv {
  DB: D1Database;
  LEARNING_OBSERVATION_TENANT?: string;
}

interface ApplicationEnv {
  DB: D1Database;
  LEARNING_APPLICATION_TENANT?: string;
}

export async function readReviewedGuidance(env: ApplicationEnv, tenantSlug: string, policy?: LearningPolicy): Promise<string[]> {
  const applicationAllowed = policy ? policy.application : env.LEARNING_APPLICATION_TENANT?.trim() === tenantSlug;
  if (!tenantSlug || !applicationAllowed) return [];

  const {results} = await env.DB.prepare(`
    SELECT c.category, c.rule_ar
    FROM learning_observation_candidates c
    WHERE c.tenant_slug = ? AND c.evaluator_version = ?
      AND (
        SELECT r.state FROM learning_observation_reviews r
        WHERE r.tenant_slug = c.tenant_slug AND r.evaluator_version = c.evaluator_version
          AND r.fingerprint = c.fingerprint
        ORDER BY r.revision DESC LIMIT 1
      ) = 'approved'
    ORDER BY c.evidence_count DESC, c.max_confidence DESC, c.fingerprint
    LIMIT 16
  `).bind(tenantSlug, evaluatorVersion).all<{category: string; rule_ar: string}>();

  const rules = new Set<string>();
  for (const {category, rule_ar} of results) {
    if (isObservationCategory(category) && rule_ar === reviewRules[category]) rules.add(reviewRules[category]);
    if (rules.size === 4) break;
  }
  return [...rules];
}

export function observesTenant(env: ObservationEnv, tenantSlug: string): boolean {
  return Boolean(tenantSlug) && env.LEARNING_OBSERVATION_TENANT?.trim() === tenantSlug;
}

function isObservationCategory(value: unknown): value is ObservationCategory {
  return typeof value === 'string' && Object.hasOwn(reviewRules, value);
}

function collectSignals(evaluation: LearningEvaluation): ObservationSignal[] {
  if (!Number.isFinite(evaluation.score_overall)) return [];
  const signals = new Map<ObservationCategory, number>();
  for (const candidate of evaluation.candidate_learnings ?? []) {
    if (candidate.scope === 'global' || !isObservationCategory(candidate.category) || !validateLearning(candidate.rule_ar)) continue;
    const confidence = candidate.confidence ?? evaluation.score_overall / 100;
    if (!Number.isFinite(confidence) || confidence < 0.55) continue;
    signals.set(candidate.category, Math.max(signals.get(candidate.category) ?? 0, Math.min(100, Math.round(confidence * 100))));
  }
  return [...signals.entries()];
}

export async function stageLearningObservation(
  env: ObservationEnv,
  evaluationWrite: D1PreparedStatement,
  tenantSlug: string,
  sessionId: string,
  evaluation: LearningEvaluation,
  policy?: LearningPolicy,
): Promise<LearningObservationMessage | null> {
  const signals = (policy ? policy.observation : observesTenant(env,tenantSlug)) ? collectSignals(evaluation) : [];
  if (!signals.length) {
    await evaluationWrite.run();
    return null;
  }

  const result = await env.DB.batch([
    evaluationWrite,
    env.DB.prepare(`INSERT INTO learning_observation_events (tenant_slug,session_id,evaluator_version,signals_json)
      SELECT ?,?,?,? FROM call_sessions WHERE tenant_slug=? AND id=?
      ON CONFLICT (tenant_slug,session_id,evaluator_version) DO NOTHING`)
      .bind(tenantSlug,sessionId,evaluatorVersion,JSON.stringify(signals),tenantSlug,sessionId),
  ]);
  return result[1].meta.changes ? {type:'observe_learning', tenantSlug, sessionId, evaluatorVersion} : null;
}

async function fingerprint(category: ObservationCategory): Promise<string> {
  const bytes = new TextEncoder().encode(`${category}\n${reviewRules[category].normalize('NFKC')}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function processLearningObservation(env: ObservationEnv, msg: LearningObservationMessage, policy?: LearningPolicy): Promise<void> {
  if (!(policy ? policy.observation : observesTenant(env,msg.tenantSlug)) || msg.evaluatorVersion !== evaluatorVersion) return;
  const key = [msg.tenantSlug,msg.sessionId,msg.evaluatorVersion] as const;
  const pendingFilter = 'tenant_slug=? AND session_id=? AND evaluator_version=? AND processed_at IS NULL';
  const event = await env.DB.prepare(`SELECT signals_json FROM learning_observation_events WHERE ${pendingFilter}`)
    .bind(...key).first<{signals_json:string}>();
  if (!event) return;

  const signals: ObservationSignal[] = JSON.parse(event.signals_json);
  const updates = await Promise.all(signals.map(async ([category,confidence]) =>
    env.DB.prepare(`INSERT INTO learning_observation_candidates
      (tenant_slug,evaluator_version,fingerprint,category,rule_ar,max_confidence,first_seen_at,last_seen_at)
      SELECT tenant_slug,evaluator_version,?,?,?,?,created_at,created_at
      FROM learning_observation_events WHERE ${pendingFilter}
      ON CONFLICT (tenant_slug,evaluator_version,fingerprint) DO UPDATE SET
        evidence_count=evidence_count+1,max_confidence=max(max_confidence,excluded.max_confidence),
        first_seen_at=min(first_seen_at,excluded.first_seen_at),last_seen_at=max(last_seen_at,excluded.last_seen_at)`)
      .bind(await fingerprint(category),category,reviewRules[category],confidence,...key)
  ));
  await env.DB.batch([
    ...updates,
    env.DB.prepare(`UPDATE learning_observation_events SET processed_at=unixepoch() WHERE ${pendingFilter}`).bind(...key),
  ]);
}

export async function recoverLearningObservations(
  env: ObservationEnv,
  enqueue: (messages: MessageSendRequest<LearningObservationMessage>[]) => Promise<unknown>,
): Promise<void> {
  // Recover every tenant with pending events, not one env-scoped tenant. The
  // processor checks each tenant's policy before it writes anything.
  const pending = await env.DB.prepare(`SELECT tenant_slug,session_id FROM learning_observation_events
    WHERE evaluator_version=? AND processed_at IS NULL ORDER BY created_at,tenant_slug,session_id LIMIT 20`)
    .bind(evaluatorVersion).all<{tenant_slug:string;session_id:string}>();
  if (pending.results.length) {
    await enqueue(pending.results.map(row => ({
      body:{type:'observe_learning',tenantSlug:row.tenant_slug,sessionId:row.session_id,evaluatorVersion},
    })));
  }
}
