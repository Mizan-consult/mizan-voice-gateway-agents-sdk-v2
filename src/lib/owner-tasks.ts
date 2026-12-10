import { businessSkillAvailable, businessSkillLabels } from "./business-skills";
import { canUseCapability, type CapabilityEnv } from "./capabilities";
import { redactOps } from "./operations";
import { currentChatRole, type ChatActor } from "./runtime-context";

interface TaskRow {
  id: string;
  role: string;
  state: string;
  result: string | null;
  delivery_id: string | null;
  failure_code: string | null;
  touched: number;
  created_at: number;
  acknowledged?: number;
}

export type TaskProposal = { action: "start"; skill: string; brief: string } | { action: "retry"; id: string };
export type TaskView = TaskRow & { label: string; stateLabel: string; failureLabel: string | null };

export async function ownerTaskAllowed(env: CapabilityEnv, slug: string, actor: ChatActor) {
  return env.COMPANY_OPERATIONS === "enabled" && canUseCapability(actor.role, "workflow") &&
    await currentChatRole(env.DB, slug, actor) === actor.role;
}

export async function taskKey(slug: string, conversation: string, skill: string, brief: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([slug, conversation, skill, brief])));
  return "owner-" + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

const taskFields = "id,role,state,result,delivery_id,failure_code,touched,created_at";
export const taskReceiptPrefix = "[task-received] ";
const taskReceiptBody = (id: string) => taskReceiptPrefix + id;
function taskView(row: TaskRow): TaskView {
  const ready = ["review", "approved", "rejected", "publishing", "check_delivery", "published"].includes(row.state);
  return { ...row, label: businessSkillLabels[row.role] ?? row.role, stateLabel: row.state === "published" && !row.delivery_id ? "التسليم غير مؤكد" : taskStateLabel(row.state),
    failureLabel: row.failure_code ? failureLabels[row.failure_code] ?? row.failure_code : null,
    result: ready && row.result ? redactOps(row.result) : null };
}

export async function readOwnerTask(env: CapabilityEnv, slug: string, actor: ChatActor, id: string) {
  if (!await ownerTaskAllowed(env, slug, actor)) throw Error("forbidden");
  if (typeof id !== "string" || !id.trim() || id.length > 128) throw Error("invalid_task_id");
  const row = await env.DB.prepare("SELECT " + taskFields + " FROM company_tasks WHERE id=? AND tenant_slug=?")
    .bind(id, slug).first<TaskRow>();
  if (row && actor.channel === "dashboard") {
    const receipt = await env.DB.prepare("SELECT 1 AS ok FROM voice_chat_messages WHERE tenant_slug=? AND conversation_id=? AND role='tenant' AND body=? LIMIT 1").bind(slug, actor.conversationId, taskReceiptBody(id)).first();
    row.acknowledged = receipt ? 1 : 0;
  }
  return row ? taskView(row) : null;
}

// The existing owner task key encodes tenant, conversation, skill and the exact
// stored (redacted) brief. Verify it rather than trusting a model message or a
// tenant-wide newest row. This also recovers tasks queued before this change.
export async function listChatTasks(env: CapabilityEnv, slug: string, actor: ChatActor, skill?: string): Promise<TaskView[]> {
  if (!await ownerTaskAllowed(env, slug, actor)) return [];
  const ids: string[] = [];
  let before = Number.MAX_SAFE_INTEGER;
  while (ids.length < 20) {
    const page = await env.DB.prepare(`SELECT rowid AS position,id,role,brief FROM company_tasks
      WHERE tenant_slug=? AND id LIKE 'owner-%' AND rowid<? AND (? IS NULL OR role=?) ORDER BY rowid DESC LIMIT 50`)
      .bind(slug, before, skill ?? null, skill ?? null).all<{ position: number; id: string; role: string; brief: string }>();
    for (const row of page.results) {
      if (row.id !== await taskKey(slug, actor.conversationId, row.role, row.brief)) continue;
      ids.push(row.id);
      if (ids.length === 20) break;
    }
    if (page.results.length < 50) break;
    before = page.results.at(-1)!.position;
  }
  if (!ids.length || !await ownerTaskAllowed(env, slug, actor)) return [];
  const rows = await env.DB.prepare("SELECT " + taskFields + ", EXISTS(SELECT 1 FROM voice_chat_messages m WHERE m.tenant_slug=company_tasks.tenant_slug AND m.conversation_id=? AND m.role='tenant' AND m.body=? || company_tasks.id) AS acknowledged FROM company_tasks WHERE tenant_slug=? AND id IN (" +
    ids.map(() => "?").join(",") + ") ORDER BY rowid DESC").bind(actor.conversationId, taskReceiptPrefix, slug, ...ids).all<TaskRow>();
  return rows.results.map(taskView);
}

// An explicit receipt is a user action, not a model claim or a publication.
export async function acknowledgeOwnerTask(env: CapabilityEnv, slug: string, actor: ChatActor, id: unknown) {
  if (actor.channel !== "dashboard" || typeof id !== "string" || !await ownerTaskAllowed(env, slug, actor)) return false;
  const task = (await listChatTasks(env, slug, actor)).find(t => t.id === id && !!t.result);
  if (!task || !await ownerTaskAllowed(env, slug, actor)) return false;
  const body = taskReceiptBody(id);
  await env.DB.prepare(`INSERT INTO voice_chat_messages(tenant_slug,conversation_id,channel,sender,role,body)
    SELECT ?,?,?,?,'tenant',? WHERE NOT EXISTS(SELECT 1 FROM voice_chat_messages WHERE tenant_slug=? AND conversation_id=? AND role='tenant' AND body=?)`)
    .bind(slug,actor.conversationId,actor.channel,actor.sender,body,slug,actor.conversationId,body).run();
  return true;
}

export async function latestOwnerTask(env: CapabilityEnv, slug: string, actor: ChatActor, skill?: string, scope?: string) {
  if (!await ownerTaskAllowed(env, slug, actor)) throw Error("forbidden");
  if (skill && !Object.hasOwn(businessSkillLabels, skill)) throw Error("invalid_task_skill");
  if (scope !== "tenant") return (await listChatTasks(env, slug, actor, skill))[0] ?? null;
  const row = await env.DB.prepare("SELECT " + taskFields + " FROM company_tasks WHERE tenant_slug=? AND (? IS NULL OR role=?) ORDER BY created_at DESC,rowid DESC LIMIT 1")
    .bind(slug, skill ?? null, skill ?? null).first<TaskRow>();
  return row ? taskView(row) : null;
}

export function taskProposal(env: CapabilityEnv, skill: unknown, brief: unknown): Extract<TaskProposal, { action: "start" }> {
  if (typeof skill !== "string" || !businessSkillAvailable(env, skill) ||
      typeof brief !== "string" || !brief.trim() || brief.trim().length > 2000) throw Error("invalid_task");
  return { action: "start", skill, brief: redactOps(brief.trim()) };
}

export async function startOwnerTask(env: CapabilityEnv, slug: string, actor: ChatActor, skill: unknown, brief: unknown) {
  if (!await ownerTaskAllowed(env, slug, actor)) throw Error("forbidden");
  const proposal = taskProposal(env, skill, brief);
  const id = await taskKey(slug, actor.conversationId, proposal.skill, proposal.brief);
  await env.DB.prepare(`INSERT OR IGNORE INTO company_tasks(id,tenant_slug,role,brief) SELECT ?,?,?,?
    WHERE EXISTS(SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')
    AND (SELECT COUNT(*) FROM company_tasks WHERE tenant_slug=? AND state IN ('queued','running'))<24`)
    .bind(id, slug, proposal.skill, proposal.brief, slug, slug).run();
  const task = await readOwnerTask(env, slug, actor, id);
  if (!task) throw Error("task_not_queued");
  return task;
}

export async function retryOwnerTask(env: CapabilityEnv, slug: string, actor: ChatActor, id: string) {
  const previous = await readOwnerTask(env, slug, actor, id);
  if (!previous || !businessSkillAvailable(env, previous.role) || previous.delivery_id || previous.state !== "failed" ||
      !["execution_failed", "execution_timeout", "empty_result"].includes(previous.failure_code ?? "")) throw Error("retry_not_allowed");
  const result = await env.DB.prepare(`UPDATE company_tasks SET state='queued',failure_code=NULL,touched=unixepoch()
    WHERE tenant_slug=? AND id=? AND state='failed' AND role=? AND delivery_id IS NULL AND failure_code=?
    AND (SELECT COUNT(*) FROM company_tasks WHERE tenant_slug=? AND state IN ('queued','running'))<24`)
    .bind(slug, id, previous.role, previous.failure_code, slug).run();
  if (!result.meta.changes) throw Error("retry_not_queued");
  return await readOwnerTask(env, slug, actor, id);
}

const states: Record<string, string> = {
  queued: "في الانتظار", running: "قيد التنفيذ", review: "النتيجة جاهزة للمراجعة", approved: "تمت الموافقة",
  rejected: "مرفوضة", failed: "فشلت المهمة", blocked: "المهمة متوقفة لوجود عائق",
  publishing: "جاري التحقق من النشر", check_delivery: "التسليم غير مؤكد", published: "النشر مسجل",
};
const failureLabels: Record<string, string> = {
  executor_unconfigured: "منفذ المهمة غير مهيأ",
  execution_failed: "تعذر تنفيذ المهمة",
  execution_timeout: "انتهت مهلة التنفيذ",
  empty_result: "لم يرجع المنفذ نتيجة",
  delivery_unknown: "نتيجة التسليم تحتاج مراجعة",
};
const taskStateLabel = (state: string) => states[state] ?? state;
export function formatOwnerTask(task: TaskView): string {
  return [task.label + " — " + task.stateLabel, "معرّف المهمة: " + task.id,
    task.failureLabel ? "سبب الحالة: " + task.failureLabel + " (" + task.failure_code + ")" : null,
    task.result || null, task.result && task.acknowledged !== undefined ? (task.acknowledged ? "المستخدم أكد استلام النتيجة" : "استلام المستخدم غير مؤكد") : null, task.delivery_id ? "إيصال مسجل: " + task.delivery_id : null].filter(Boolean).join("\n");
}
