// Artifact API.
//
// Tenant scope always comes from the signed session passed by the Worker
// entry point. There is no tenant query/body override. Unknown ids, ids from
// another tenant and guessed ids all return the same 404.
import type { SessionUser } from "../auth";
import type { Mailer } from "../mail/types";
import { ARTIFACT_CONTRACT, ARTIFACT_CONTRACT_VERSION, isArtifactId } from "./contract";
import { artifactCardHtml } from "./card";
import { deliverArtifact, type ArtifactDeliveryOutcome, type ArtifactDeliveryRequest } from "./delivery";
import { artifactPreviewResponse, artifactContentResponse } from "./retrieval";
import { ARTIFACT_MAX_LIMIT, artifactMember, listArtifacts, resolveArtifact, type ArtifactEnv } from "./sources";

const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { ...headers, ...extra } });

const route = /^\/api\/client\/artifacts(?:\/([^/]+))?(?:\/(content|preview|card|deliver))?$/u;

// null = parameter absent (use the default), false = present but invalid.
function parseBefore(value: string | null): number | null | false {
  if (value === null) return null;
  if (!/^\d{1,12}$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}

function parseLimit(value: string | null): number | null | false {
  if (value === null) return null;
  if (!/^\d{1,3}$/u.test(value)) return false;
  const parsed = Number(value);
  return parsed >= 1 && parsed <= ARTIFACT_MAX_LIMIT ? parsed : false;
}

export async function artifactsApi(
  request: Request,
  env: ArtifactEnv,
  url: URL,
  user: SessionUser,
  mailerFactory?: () => Mailer,
): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/client/artifacts")) return null;
  const match = url.pathname.match(route);
  if (!match) return json({ error: "Not found" }, 404);
  if (!await artifactMember(env.DB, user)) return json({ error: "Forbidden" }, 403);

  const id = match[1];
  const action = match[2] ?? null;
  if (!id) {
    if (action) return json({ error: "Not found" }, 404);
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    for (const key of url.searchParams.keys()) {
      if (key !== "limit" && key !== "before") return json({ error: "Invalid query" }, 400);
    }
    const limit = parseLimit(url.searchParams.get("limit"));
    const before = parseBefore(url.searchParams.get("before"));
    if (limit === false || before === false) return json({ error: "Invalid query" }, 400);
    const history = await listArtifacts(env, user, { limit: limit ?? undefined, before: before ?? null });
    return json({
      contract: ARTIFACT_CONTRACT,
      version: ARTIFACT_CONTRACT_VERSION,
      tenant_scope: user.tenantSlug,
      ...history,
    });
  }

  if (!isArtifactId(id)) return json({ error: "Not found" }, 404);
  if ([...url.searchParams.keys()].length) return json({ error: "Invalid query" }, 400);
  const resolved = await resolveArtifact(env, user, id);
  if (!resolved) return json({ error: "Not found" }, 404);

  if (action === "content") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return artifactContentResponse(resolved);
  }
  if (action === "preview") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return artifactPreviewResponse(resolved);
  }
  if (action === "card") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return new Response(artifactCardHtml(resolved.reference), {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
        "X-Frame-Options": "SAMEORIGIN",
      },
    });
  }
  if (action === "deliver") {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let body: ArtifactDeliveryRequest;
    try {
      body = await request.json<ArtifactDeliveryRequest>();
    } catch {
      return json({ error: "Malformed JSON" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid delivery request" }, 400);
    if (!mailerFactory) {
      const outcome: ArtifactDeliveryOutcome = {
        channel: "email", state: "not_configured", provider_accepted: false, delivery_confirmed: false,
        code: null, retryable: false, note: "The existing mail transport is not available in this environment.",
      };
      return json({ artifact_id: resolved.reference.id, delivery: outcome }, 503);
    }
    const outcome = await deliverArtifact({
      db: env.DB,
      tenant: user.tenantSlug,
      reference: resolved.reference,
      text: resolved.text,
      mailer: mailerFactory(),
      request: body,
    });
    const status = outcome.state === "accepted" ? 202
      : outcome.state === "rate_limited" ? 429
      : outcome.state === "not_configured" ? 503 : 502;
    return json({ artifact_id: resolved.reference.id, delivery: outcome }, status);
  }

  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  return json({
    artifact: resolved.reference,
    links: {
      self: `/api/client/artifacts/${resolved.reference.id}`,
      content: resolved.reference.retrieval.href,
      preview: resolved.reference.preview.href,
      card: `/api/client/artifacts/${resolved.reference.id}/card`,
      deliver: `/api/client/artifacts/${resolved.reference.id}/deliver`,
    },
  });
}
