/**
 * Mizan Workspace HTTP application (Hono).
 *
 * Mounted into the existing Worker for /api/client/workspace/*; the legacy
 * read-only contract endpoints (summary, executions, contract) are delegated
 * to workspaceApi, so existing clients keep working. Authentication happens in
 * the Worker before this app; every handler still rechecks membership and maps
 * the role from D1 on each request.
 */
import { Hono, type Context } from "hono";
import type { SessionUser } from "./auth";
import type { OwnerRole } from "./capabilities";
import {
  WORKSPACE_LIMITS, WorkspaceError, cancelRun, createConversation, executeRun, getConversation,
  getRun, isRunId, listConversations, listMessages, ownerRole, readRunEvents, reapStaleRuns, runEventStream, sseHeaders,
  submitMessage, updateConversation, validateAgent, type WorkspaceEnv,
} from "./workspace-conversations";
import { workspaceAgentAvailability } from "./workspace-catalog";
import { retryOwnerTask, startOwnerTask } from "./owner-tasks";
import {
  MemoryError, MEMORY_CLASSES, MEMORY_RETENTION_CLASSES, MEMORY_STATUSES,
  createMemory, deleteMemory, getDeletionReceipt, listDeletionReceipts, listMemory, memoryPolicy, verifyMemoryDeletion,
  memoryTarget, purgeMemory, resolveMemory, shareMemoryToGlobal, verifyMemory,
  type MemoryClass, type MemoryRetentionClass, type MemoryScope, type MemoryStatus,
} from "./workspace-memory";
import { workspaceApi } from "./workspace";
import { generateProspectQuestions, ProspectInputError, QUESTION_PERSONAS } from "./prospect-questions";

export const WORKSPACE_APP_CONTRACT = "mizan.workspace.app.v1" as const;

type AppContext = { Bindings: WorkspaceEnv; Variables: { role: OwnerRole } };

export interface WorkspaceAppOptions {
  /** Injectable for focused tests; production uses the real streaming executor. */
  executor?: (env: WorkspaceEnv, runId: string, signal?: AbortSignal) => Promise<void>;
}

const json = (c: Context<AppContext>, data: unknown, status = 200) =>
  c.json(data, status as 200, { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });

async function readJson(c: Context<AppContext>): Promise<Record<string, unknown>> {
  let value: unknown;
  try { value = await c.req.json(); } catch { throw new WorkspaceError("Malformed JSON", 400); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WorkspaceError("Expected a JSON object", 400);
  return value as Record<string, unknown>;
}

function onlyQuery(c: Context<AppContext>, allowed: string[]): URLSearchParams {
  const params = new URL(c.req.url).searchParams;
  for (const key of params.keys()) if (!allowed.includes(key)) throw new WorkspaceError("Unsupported query parameter", 400);
  return params;
}

function limitOf(params: URLSearchParams): number | undefined {
  const raw = params.get("limit");
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new WorkspaceError("Invalid limit", 400);
  return value;
}

export function createWorkspaceApp(user: SessionUser, options: WorkspaceAppOptions = {}): Hono<AppContext> {
  const app = new Hono<AppContext>();

  app.onError((error, c) => {
    if (error instanceof WorkspaceError || error instanceof MemoryError) {
      return json(c, { error: error.message }, error.status);
    }
    if (error instanceof ProspectInputError) return json(c, { error: error.message }, 400);
    console.error("Workspace app error:", error instanceof Error ? error.name : "unknown");
    return json(c, { error: "Workspace unavailable" }, 503);
  });

  app.use("*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      const origin = c.req.header("Origin");
      if (origin && origin !== new URL(c.req.url).origin) return json(c, { error: "Forbidden" }, 403);
      const type = (c.req.header("Content-Type") ?? "").toLowerCase();
      if (c.req.method !== "DELETE" && !type.startsWith("application/json")) {
        return json(c, { error: "Expected application/json" }, 415);
      }
    }
    await next();
  });

  // Membership, role and tenant status are rechecked per request from D1.
  app.use("*", async (c, next) => {
    const member = await c.env.DB.prepare(`SELECT u.role FROM portal_users u JOIN tenants t ON t.slug = u.tenant_slug
      WHERE u.id = ? AND u.tenant_slug = ? AND t.status <> 'suspended'`)
      .bind(user.id, user.tenantSlug).first<{ role: string }>();
    if (!member) {
      console.warn("workspace_membership_denied", { tenantSlug: user.tenantSlug });
      return json(c, {
        error: "Forbidden",
        reason: "الحساب غير مفعّل في مساحة العمل هذه أو مساحة العمل غير متاحة الآن. سجّل الدخول بحساب مساحة العمل أو تواصل مع مسؤولها.",
      }, 403);
    }
    c.set("role", ownerRole(member.role));
    await next();
  });

  const scheduleRun = (c: Context<AppContext>, runId: string) => {
    const executor = options.executor ?? executeRun;
    const task = executor(c.env, runId).catch(error => {
      console.warn("workspace_run_schedule_failed", { runId, name: error instanceof Error ? error.name : "unknown" });
    });
    try { c.executionCtx.waitUntil(task); } catch { void task; }
  };

  app.get("/api/client/workspace/home", async c => {
    const [conversations, activeRuns] = await Promise.all([
      c.env.DB.prepare(`SELECT COUNT(*) AS n, SUM(state = 'active') AS active FROM workspace_conversations
        WHERE tenant_slug = ? AND owner_user_id = ?`).bind(user.tenantSlug, user.id).first<{ n: number; active: number | null }>(),
      c.env.DB.prepare(`SELECT COUNT(*) AS n FROM workspace_runs WHERE tenant_slug = ? AND user_id = ? AND state IN ('queued','running')`)
        .bind(user.tenantSlug, user.id).first<{ n: number }>(),
    ]);
    return json(c, {
      contract: WORKSPACE_APP_CONTRACT,
      tenant_scope: user.tenantSlug,
      generated_at: Math.floor(Date.now() / 1000),
      identity: { name: "Mizan", default_language: "ar-EG", languages: ["ar-EG", "en"], centrally_controlled: true },
      conversations: { total: conversations?.n ?? 0, active: conversations?.active ?? 0 },
      runs: { active: activeRuns?.n ?? 0 },
      endpoints: {
        conversations: "/api/client/workspace/conversations",
        executions: "/api/client/workspace/executions",
        glassbox: "/api/client/glassbox",
        artifacts: "/api/client/artifacts",
        catalog: "/api/client/workspace/catalog",
        memory: "/api/client/workspace/memory",
      },
    });
  });

  app.get("/api/client/workspace/catalog", async c => {
    onlyQuery(c, []);
    // Loaded on demand; the route still runs the real discovery in production.
    const { workspaceCatalog } = await import("./workspace-catalog");
    return json(c, await workspaceCatalog(c.env, user, c.get("role")));
  });

  app.post("/api/client/workspace/prospect-questions", async c => {
    const role = c.get("role");
    if (role !== "tenant_admin" && role !== "platform_owner") return json(c, { error: "Forbidden" }, 403);
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["personas", "languages", "limit"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    if (role !== "platform_owner" && Array.isArray(body.personas) && body.personas.includes("owner")) {
      return json(c, { error: "Forbidden" }, 403);
    }
    // The owner persona covers platform-wide questions; tenant admins get the
    // rest unless they name their own subset.
    const personas = body.personas ?? (role === "platform_owner" ? undefined : QUESTION_PERSONAS.filter(persona => persona !== "owner"));
    return json(c, await generateProspectQuestions(c.env.DB, user.tenantSlug, {
      personas, languages: body.languages, limit: body.limit,
    }));
  });

  // --- Conversations -------------------------------------------------------

  app.post("/api/client/workspace/conversations", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["title", "agent"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    if (body.agent !== undefined) {
      const agent = validateAgent(body.agent);
      const availability = await workspaceAgentAvailability(c.env, user, c.get("role"), agent);
      if (availability.status !== "available") {
        return json(c, { error: "Agent unavailable", reason: availability.reason }, 409);
      }
    }
    return json(c, await createConversation(c.env.DB, user, { title: body.title, agent: body.agent }), 201);
  });

  app.get("/api/client/workspace/conversations", async c => {
    const params = onlyQuery(c, ["before", "limit", "q"]);
    return json(c, await listConversations(c.env.DB, user, {
      before: params.get("before"), limit: limitOf(params), q: params.get("q"),
    }));
  });

  app.get("/api/client/workspace/conversations/:id", async c => {
    onlyQuery(c, []);
    const conversation = await getConversation(c.env.DB, user, c.req.param("id"));
    const latest = await c.env.DB.prepare(`SELECT id,state,created_at,updated_at,error_code FROM workspace_runs
      WHERE conversation_id = ? AND tenant_slug = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
      .bind(conversation.id, user.tenantSlug, user.id).first<{ id: string; state: string; created_at: number; updated_at: number; error_code: string | null }>();
    return json(c, { conversation, latest_run: latest ?? null });
  });

  app.patch("/api/client/workspace/conversations/:id", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["title", "state"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    return json(c, await updateConversation(c.env.DB, user, c.req.param("id"), { title: body.title, state: body.state }));
  });

  app.get("/api/client/workspace/conversations/:id/messages", async c => {
    const params = onlyQuery(c, ["before", "limit"]);
    return json(c, await listMessages(c.env.DB, user, c.req.param("id"), {
      before: params.get("before"), limit: limitOf(params),
    }));
  });

  app.post("/api/client/workspace/conversations/:id/messages", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["body", "client_message_id"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    const budget = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM workspace_messages m
      JOIN workspace_conversations conv ON conv.id = m.conversation_id
      WHERE conv.tenant_slug = ? AND conv.owner_user_id = ? AND m.role = 'user' AND m.created_at >= unixepoch() - 86400`)
      .bind(user.tenantSlug, user.id).first<{ n: number }>();
    if ((budget?.n ?? 0) >= 200) throw new WorkspaceError("Daily message limit reached", 429);
    const result = await submitMessage(c.env.DB, user, c.req.param("id"), {
      body: body.body, clientMessageId: body.client_message_id,
    });
    if (!result.duplicate && result.run.state === "queued") scheduleRun(c, result.run.id);
    return json(c, result, result.duplicate ? 200 : 201);
  });

  // --- Runs and streaming --------------------------------------------------

  // Owner-scoped run history for the Tasks view. Only this user's runs in this
  // tenant are returned; the cursor is keyset on (created_at, id).
  app.get("/api/client/workspace/runs", async c => {
    // A run whose executor died never finalizes; recover it so the owner can act again.
    await reapStaleRuns(c.env.DB);
    const params = onlyQuery(c, ["before", "limit", "state"]);
    const rawLimit = limitOf(params);
    const limit = rawLimit === undefined ? 20 : rawLimit;
    if (limit < 1 || limit > 50) throw new WorkspaceError("Invalid limit", 400);
    const state = params.get("state");
    if (state !== null && !["queued", "running", "succeeded", "failed", "cancelled", "interrupted"].includes(state)) {
      throw new WorkspaceError("Invalid state", 400);
    }
    let before: { ts: number; id: string } | null = null;
    const rawBefore = params.get("before");
    if (rawBefore !== null) {
      const separator = rawBefore.indexOf(".");
      const ts = Number(rawBefore.slice(0, separator));
      const id = rawBefore.slice(separator + 1);
      if (separator < 1 || !Number.isSafeInteger(ts) || ts < 0 || !isRunId(id)) throw new WorkspaceError("Invalid cursor", 400);
      before = { ts, id };
    }
    const clauses = ["r.tenant_slug = ?", "r.user_id = ?"];
    const args: (string | number)[] = [user.tenantSlug, user.id];
    if (state !== null) { clauses.push("r.state = ?"); args.push(state); }
    if (before) {
      clauses.push("(r.created_at < ? OR (r.created_at = ? AND r.id < ?))");
      args.push(before.ts, before.ts, before.id);
    }
    const rows = await c.env.DB.prepare(`SELECT r.id,r.conversation_id,r.state,r.cancel_requested,r.error_code,
        r.started_at,r.heartbeat_at,r.finished_at,r.created_at,r.updated_at,
        c.title AS conversation_title,c.agent AS conversation_agent
      FROM workspace_runs r
      JOIN workspace_conversations c ON c.id = r.conversation_id AND c.tenant_slug = r.tenant_slug
      WHERE ${clauses.join(" AND ")}
      ORDER BY r.created_at DESC, r.id DESC LIMIT ?`).bind(...args, limit + 1)
      .all<{
        id: string; conversation_id: string; state: string; cancel_requested: number; error_code: string | null;
        started_at: number | null; heartbeat_at: number | null; finished_at: number | null;
        created_at: number; updated_at: number; conversation_title: string; conversation_agent: string;
      }>();
    const page = rows.results.slice(0, limit);
    const last = page.at(-1);
    return json(c, {
      contract: WORKSPACE_APP_CONTRACT,
      tenant_scope: user.tenantSlug,
      runs: page.map(row => ({
        id: row.id,
        conversation_id: row.conversation_id,
        conversation_title: row.conversation_title,
        conversation_agent: row.conversation_agent,
        state: row.state,
        cancel_requested: row.cancel_requested === 1,
        error_code: row.error_code,
        started_at: row.started_at,
        heartbeat_at: row.heartbeat_at,
        finished_at: row.finished_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })),
      next_before: rows.results.length > limit && last ? `${last.created_at}.${last.id}` : null,
    });
  });

  app.get("/api/client/workspace/runs/:runId", async c => {
    onlyQuery(c, []);
    return json(c, await getRun(c.env.DB, user, c.req.param("runId")));
  });

  // Stored event history as JSON for the persistent activity timeline and
  // receipts/sources panel. Reads only what the executor already stored.
  app.get("/api/client/workspace/runs/:runId/history", async c => {
    const params = onlyQuery(c, ["after", "limit"]);
    const afterRaw = params.get("after") ?? "0";
    const after = Number(afterRaw);
    if (!Number.isSafeInteger(after) || after < 0) throw new WorkspaceError("Invalid after cursor", 400);
    const rawLimit = limitOf(params);
    const limit = rawLimit === undefined ? 200 : rawLimit;
    if (limit < 1 || limit > 200) throw new WorkspaceError("Invalid limit", 400);
    const run = await getRun(c.env.DB, user, c.req.param("runId"));
    const rows = await readRunEvents(c.env.DB, run.id, after, limit + 1);
    const page = rows.slice(0, limit);
    const events = page.map(row => {
      let payload: unknown;
      try { payload = JSON.parse(row.payload || "{}"); } catch { payload = {}; }
      return {
        seq: row.seq,
        type: row.type,
        payload: payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {},
        created_at: row.created_at,
      };
    });
    return json(c, {
      contract: WORKSPACE_APP_CONTRACT,
      tenant_scope: user.tenantSlug,
      run,
      events,
      next_after: rows.length > limit ? page.at(-1)?.seq ?? null : null,
    });
  });

  // Confirm a task proposal that is stored on this run. The proposal payload
  // comes from the stored event, never from the client; the existing
  // owner-task contract performs and deduplicates the actual task record.
  app.post("/api/client/workspace/runs/:runId/tasks", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => key !== "event_seq")) throw new WorkspaceError("Unsupported field", 400);
    const seq = body.event_seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) throw new WorkspaceError("Invalid event_seq", 400);
    const run = await getRun(c.env.DB, user, c.req.param("runId"));
    const event = await c.env.DB.prepare(`SELECT seq,payload FROM workspace_run_events
      WHERE run_id = ? AND seq = ? AND type = 'task.proposed'`).bind(run.id, seq)
      .first<{ seq: number; payload: string }>();
    if (!event) throw new WorkspaceError("Task proposal not found", 404);
    let proposal: Record<string, unknown>;
    try { proposal = JSON.parse(event.payload || "{}") as Record<string, unknown>; } catch { proposal = {}; }
    const action = proposal.action;
    if (action !== "start" && action !== "retry") throw new WorkspaceError("Task proposal is incomplete", 409);
    if (action === "start" && (typeof proposal.skill !== "string" || typeof proposal.brief !== "string")) {
      throw new WorkspaceError("Task proposal is incomplete", 409);
    }
    if (action === "retry" && typeof proposal.id !== "string") throw new WorkspaceError("Task proposal is incomplete", 409);
    const actor = { channel: "dashboard" as const, sender: user.id, role: c.get("role"), conversationId: run.conversation_id };
    try {
      const receipt = action === "start"
        ? await startOwnerTask(c.env, user.tenantSlug, actor, proposal.skill, proposal.brief)
        : await retryOwnerTask(c.env, user.tenantSlug, actor, proposal.id as string);
      if (!receipt) throw Error("task_not_queued");
      const queue = (c.env as WorkspaceEnv & { BACKGROUND_QUEUE?: { send(message: unknown): Promise<void> } }).BACKGROUND_QUEUE;
      if (receipt.state === "queued" && queue) {
        const delivery = queue.send({ type: "company_task", tenantSlug: user.tenantSlug, taskId: receipt.id })
          .catch(error => console.warn("workspace_task_queue_unavailable", { runId: run.id, name: error instanceof Error ? error.name : "unknown" }));
        try { c.executionCtx.waitUntil(delivery); } catch { void delivery; }
      }
      return json(c, {
        contract: WORKSPACE_APP_CONTRACT,
        task: {
          id: receipt.id,
          label: receipt.label,
          state: receipt.state,
          stateLabel: receipt.stateLabel,
          failure_code: receipt.failure_code,
          failureLabel: receipt.failureLabel,
          delivery_id: receipt.delivery_id,
          touched: receipt.touched,
        },
      }, 201);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (reason === "forbidden") throw new WorkspaceError("Forbidden", 403);
      if (reason === "invalid_task" || reason === "invalid_task_id" || reason === "invalid_task_skill") {
        throw new WorkspaceError("Task proposal is invalid", 400);
      }
      if (reason === "retry_not_allowed" || reason === "retry_not_queued" || reason === "task_not_queued") {
        throw new WorkspaceError("Task action is not available for this task", 409);
      }
      console.warn("workspace_task_action_failed", { runId: run.id, name: error instanceof Error ? error.name : "unknown" });
      throw new WorkspaceError("Task action failed", 409);
    }
  });

  app.post("/api/client/workspace/runs/:runId/cancel", async c => {
    return json(c, await cancelRun(c.env.DB, user, c.req.param("runId")));
  });

  app.get("/api/client/workspace/runs/:runId/events", async c => {
    onlyQuery(c, ["after"]);
    const run = await getRun(c.env.DB, user, c.req.param("runId"));
    const raw = c.req.header("Last-Event-Id") ?? c.req.query("after") ?? "0";
    const after = Number(raw);
    if (!Number.isSafeInteger(after) || after < 0) throw new WorkspaceError("Invalid Last-Event-ID", 400);
    // Recovery: a queued run whose original schedule was lost is claimed by
    // the executor's compare-and-swap, never duplicated.
    if (run.state === "queued") scheduleRun(c, run.id);
    return new Response(runEventStream(c.env.DB, run.id, after, c.req.raw.signal), { headers: sseHeaders });
  });

  // --- Memory --------------------------------------------------------------

  app.get("/api/client/workspace/memory/policy", c => json(c, memoryPolicy()));

  app.get("/api/client/workspace/memory/receipts", async c => {
    const params = onlyQuery(c, ["limit"]);
    return json(c, { receipts: await listDeletionReceipts(c.env.DB, user, c.get("role"), limitOf(params)) });
  });

  app.get("/api/client/workspace/memory/receipts/:id", async c => {
    const receipt = await getDeletionReceipt(c.env.DB, user, c.get("role"), c.req.param("id"));
    if (!receipt) return json(c, { error: "Receipt not found" }, 404);
    return json(c, receipt);
  });

  app.get("/api/client/workspace/memory/receipts/:id/verify", async c =>
    json(c, await verifyMemoryDeletion(c.env.DB, user, c.get("role"), c.req.param("id"))));

  app.get("/api/client/workspace/memory", async c => {
    const params = onlyQuery(c, ["scope", "subject", "conversation", "before", "limit", "class", "key", "status"]);
    const scope = params.get("scope");
    if (scope !== null && !["global", "owner", "tenant", "customer", "task"].includes(scope)) throw new WorkspaceError("Unsupported scope", 400);
    const memoryClass = params.get("class");
    if (memoryClass !== null && !MEMORY_CLASSES.includes(memoryClass as MemoryClass)) throw new WorkspaceError("Unsupported memory class", 400);
    const status = params.get("status");
    if (status !== null && status !== "all" && !MEMORY_STATUSES.includes(status as MemoryStatus)) throw new WorkspaceError("Unsupported memory status", 400);
    return json(c, await listMemory(c.env.DB, user, c.get("role"), {
      scope: scope as MemoryScope | null,
      subjectId: params.get("subject"),
      conversationId: params.get("conversation"),
      memoryClass: memoryClass as MemoryClass | null,
      memoryKey: params.get("key"),
      status: status as MemoryStatus | "all" | null,
      before: params.get("before"),
      limit: limitOf(params),
    }));
  });

  app.post("/api/client/workspace/memory", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["scope", "content", "kind", "subject_id", "conversation_id", "expires_at", "memory_class", "memory_key"].includes(key))) {
      throw new WorkspaceError("Unsupported field", 400);
    }
    const scope = body.scope;
    if (typeof scope !== "string" || !["global", "owner", "tenant", "customer", "task"].includes(scope)) throw new WorkspaceError("Unsupported scope", 400);
    let conversationOwner: string | null = null;
    if (scope === "task") {
      const conversation = typeof body.conversation_id === "string"
        ? await c.env.DB.prepare("SELECT owner_user_id FROM workspace_conversations WHERE id = ? AND tenant_slug = ?")
          .bind(body.conversation_id, user.tenantSlug).first<{ owner_user_id: string }>()
        : null;
      if (!conversation) throw new WorkspaceError("Conversation not found", 404);
      conversationOwner = conversation.owner_user_id;
    }
    const target = memoryTarget({
      scope: scope as MemoryScope, user, role: c.get("role"),
      conversationId: typeof body.conversation_id === "string" ? body.conversation_id : null,
      conversationOwner,
      subjectId: typeof body.subject_id === "string" ? body.subject_id : null,
    });
    return json(c, await createMemory(c.env.DB, target, {
      content: body.content, kind: body.kind, expiresAt: body.expires_at,
      memoryClass: body.memory_class, memoryKey: body.memory_key, actorUserId: user.id,
    }), 201);
  });

  app.post("/api/client/workspace/memory/share", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["content", "kind"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    return json(c, await shareMemoryToGlobal(c.env.DB, user, c.get("role"), body.content, body.kind), 201);
  });

  app.post("/api/client/workspace/memory/purge", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["memory_id", "user_id", "tenant_slug", "memory_class", "retention_class", "before"].includes(key))) {
      throw new WorkspaceError("Unsupported field", 400);
    }
    const memoryClass = body.memory_class;
    if (memoryClass !== undefined && memoryClass !== null && !MEMORY_CLASSES.includes(memoryClass as MemoryClass)) {
      throw new WorkspaceError("Unsupported memory class", 400);
    }
    const retentionClass = body.retention_class;
    if (retentionClass !== undefined && retentionClass !== null && !MEMORY_RETENTION_CLASSES.includes(retentionClass as MemoryRetentionClass)) {
      throw new WorkspaceError("Unsupported retention class", 400);
    }
    return json(c, await purgeMemory(c.env.DB, user, c.get("role"), {
      memory_id: body.memory_id as string | null | undefined,
      user_id: body.user_id as string | null | undefined,
      tenant_slug: body.tenant_slug as string | null | undefined,
      memory_class: memoryClass as MemoryClass | null | undefined,
      retention_class: retentionClass as MemoryRetentionClass | null | undefined,
      before: body.before as number | null | undefined,
    }), 201);
  });

  app.post("/api/client/workspace/memory/:id/verify", async c => {
    return json(c, await verifyMemory(c.env.DB, user, c.get("role"), c.req.param("id")));
  });

  app.post("/api/client/workspace/memory/:id/resolve", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => key !== "resolution")) throw new WorkspaceError("Unsupported field", 400);
    return json(c, await resolveMemory(c.env.DB, user, c.get("role"), c.req.param("id"), body.resolution));
  });

  app.delete("/api/client/workspace/memory/:id", async c => {
    const receipt = await deleteMemory(c.env.DB, user, c.get("role"), c.req.param("id"));
    if (!receipt) return json(c, { error: "Memory not found" }, 404);
    return json(c, { ok: true, receipt });
  });

  // --- Existing contract endpoints stay on the same implementation ----------
  app.all("/api/client/workspace", c => workspaceApi(c.req.raw, c.env, user, new URL(c.req.url)));
  app.all("/api/client/workspace/*", c => workspaceApi(c.req.raw, c.env, user, new URL(c.req.url)));

  return app;
}
