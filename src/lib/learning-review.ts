import type { SessionUser } from './auth';
import { InputError } from './request-validation';
import { resolveLearningPolicy } from './learning-policy';

export const learningReviewKeyPath = '(?:/([a-z0-9-]{1,48})/([a-f0-9]{64}))?';

type ReviewActor = Pick<SessionUser, 'id' | 'role'>;
type ReviewState = 'pending' | 'approved' | 'rejected';
type ReviewKey = {version: string; fingerprint: string};

interface ReviewCandidate {
  evaluator_version:string;
  fingerprint:string;
  category:string;
  rule_ar:string;
  evidence_count:number;
  max_confidence:number;
  last_seen_at:number;
  state:ReviewState;
  revision:number;
}

const candidateSelect = `
  SELECT c.evaluator_version,c.fingerprint,c.category,c.rule_ar,c.evidence_count,c.max_confidence,c.last_seen_at,
    coalesce(r.state,'pending') AS state,coalesce(r.revision,0) AS revision
  FROM learning_observation_candidates c
  LEFT JOIN learning_observation_reviews r
    ON r.tenant_slug=c.tenant_slug AND r.evaluator_version=c.evaluator_version AND r.fingerprint=c.fingerprint
    AND r.revision=(
      SELECT max(previous.revision) FROM learning_observation_reviews previous
      WHERE previous.tenant_slug=c.tenant_slug AND previous.evaluator_version=c.evaluator_version
        AND previous.fingerprint=c.fingerprint
    )
  WHERE c.tenant_slug=?
`;

function response(value:unknown,status=200):Response {
  return Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
}

export async function learningReviewApi(
  request:Request,
  db:D1Database,
  tenant:string,
  actor:ReviewActor,
  key:ReviewKey|null,
):Promise<Response> {
  try {
    if(!key && request.method==='GET'){
      // A suggestion appears only after enough evidence; the tenant policy owns the bar.
      const policy=await resolveLearningPolicy({DB:db},tenant);
      const rows=await db.prepare(candidateSelect + `AND c.evidence_count>=? ORDER BY coalesce(r.state,'pending')='pending' DESC,c.last_seen_at DESC,c.fingerprint LIMIT 50`)
        .bind(tenant,policy.minEvidence).all<ReviewCandidate>();
      return response({candidates:rows.results});
    }
    if(!key || !['GET','PATCH'].includes(request.method)){
      return response({error:'الطريقة غير مدعومة'},405);
    }

    const ids=[tenant,key.version,key.fingerprint] as const;
    const candidateQuery=db.prepare(candidateSelect + ' AND c.evaluator_version=? AND c.fingerprint=?').bind(...ids);
    if(request.method==='GET'){
      const [candidates,evidence,history]=await db.batch([
        candidateQuery,
        db.prepare(`SELECT e.session_id,e.created_at,json_extract(signal.value,'$[1]') AS confidence
          FROM learning_observation_candidates c
          JOIN learning_observation_events e ON e.tenant_slug=c.tenant_slug AND e.evaluator_version=c.evaluator_version
          CROSS JOIN json_each(e.signals_json) signal
          WHERE c.tenant_slug=? AND c.evaluator_version=? AND c.fingerprint=? AND e.processed_at IS NOT NULL
            AND json_extract(signal.value,'$[0]')=c.category
          ORDER BY e.created_at DESC,e.session_id LIMIT 5`).bind(...ids),
        db.prepare(`SELECT revision,state,reviewer_id,reviewer_role,reviewed_at FROM learning_observation_reviews
          WHERE tenant_slug=? AND evaluator_version=? AND fingerprint=? ORDER BY revision DESC LIMIT 20`).bind(...ids),
      ]);
      const candidate=candidates.results[0];
      return candidate
        ? response({candidate,evidence:evidence.results,history:history.results})
        : response({error:'الاقتراح غير موجود'},404);
    }

    const {decision,expectedRevision,...extra}=await request.json<Record<string,unknown>>();
    if(Object.keys(extra).length || typeof expectedRevision!=='number' ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision<0 || expectedRevision>=Number.MAX_SAFE_INTEGER ||
      (decision!=='approve' && decision!=='reject' && decision!=='rollback')){
      throw new InputError('راجع القرار ورقم نسخة الاقتراح');
    }

    const state:ReviewState=decision==='approve'?'approved':decision==='reject'?'rejected':'pending';
    // Compare and append in one SQL statement so concurrent reviewers cannot
    // overwrite a decision or append the same revision.
    const result=await db.prepare(`WITH current_candidate AS (
      ${candidateSelect} AND c.evaluator_version=? AND c.fingerprint=?
    )
    INSERT INTO learning_observation_reviews
      (tenant_slug,evaluator_version,fingerprint,revision,state,reviewer_id,reviewer_role)
    SELECT ?,evaluator_version,fingerprint,revision+1,?,?,?
    FROM current_candidate WHERE revision=? AND (state='pending')=?
    ON CONFLICT (tenant_slug,evaluator_version,fingerprint,revision) DO NOTHING
    RETURNING revision,state,reviewed_at`)
      .bind(...ids,tenant,state,actor.id,actor.role,expectedRevision,Number(state!=='pending'))
      .first<{revision:number;state:ReviewState;reviewed_at:number}>();

    if(result)return response(result);
    const latest=await candidateQuery.first<ReviewCandidate>();
    return latest
      ? response({error:'اتغيّرت حالة الاقتراح. حدّث الصفحة وراجع النسخة الحالية.',revision:latest.revision,state:latest.state},409)
      : response({error:'الاقتراح غير موجود'},404);
  } catch(error){
    if(error instanceof Error && /no such table: learning_observation_(reviews|events|candidates)\b/u.test(error.message)){
      console.warn('Learning review schema unavailable');
      return response({error:'مراجعة الاقتراحات تحتاج تجهيز قاعدة البيانات.'},503);
    }
    throw error;
  }
}
