import { sessionToken, type SessionUser } from "../auth";
import { InputError, readJsonBody } from "../request-validation";
import { REGIONS, saveConnection, providerJson, ZohoError, type ZohoEnv } from "./connection";

export interface ZohoOAuthEnv extends ZohoEnv {
  ZOHO_CRM_OAUTH_CLIENT_ID?: string;
  ZOHO_CRM_OAUTH_CLIENT_SECRET?: string;
  ZOHO_CRM_OAUTH_REDIRECT_URI?: string;
}

export const crmOAuthPath = "/api/client/integrations/zoho/crm/oauth";
const callbackPath = crmOAuthPath + "/callback";
const redirectUri = "https://www.mizanconsult.com" + callbackPath;
const tenant = "mizan-hq";
const us = REGIONS.us;
const headers = {"Cache-Control":"no-store","Referrer-Policy":"no-referrer"};
const json = (data: unknown, status = 200) => Response.json(data,{status,headers});
const hash = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest(
  "SHA-256",new TextEncoder().encode(value),
)), n=>n.toString(16).padStart(2,"0")).join("");

function app(env: ZohoOAuthEnv, origin: string) {
  const clientId = env.ZOHO_CRM_OAUTH_CLIENT_ID?.trim();
  const secret = env.ZOHO_CRM_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !secret || env.ZOHO_CRM_OAUTH_REDIRECT_URI !== redirectUri ||
      origin !== new URL(redirectUri).origin) {
    throw new ZohoError("zoho_oauth_app_unavailable",503);
  }
  return {clientId,secret};
}

// The cross-site navigation can omit a SameSite=Strict cookie. Complete from a
// same-origin document so the POST can carry the original portal session.
export function zohoOAuthCallbackPage(url: URL) {
  if (url.origin + url.pathname !== redirectUri) return json({error:"Not found"},404);
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>ربط Zoho CRM</title>
    <p role="status">جاري إكمال ربط Zoho…</p><a href="/client#zoho">الرجوع لتكاملات Zoho</a>
    <script nonce="${nonce}">
    (async () => {
      const params = new URLSearchParams(location.search);
      history.replaceState(null, "", location.pathname);
      const result = document.querySelector("[role=status]");
      try {
        const response = await fetch("${crmOAuthPath}/complete", {
          method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({
            state:params.get("state"),code:params.has("error") ? null : params.get("code"),
            cancelled:params.has("error"),location:params.get("location"),accountsServer:params.get("accounts-server")
          }),
        });
        const data = await response.json();
        if (response.ok && data.connected === true) { location.replace("/client#zoho"); return; }
        if (response.ok && data.cancelled === true) {
          result.textContent = "تم إلغاء التفويض.";
          return;
        }
      } catch {}
      result.textContent = "الربط ما اكتملش. افتح البوابة في نفس الجلسة وابدأ من جديد.";
    })();
    </script></html>`, {headers:{
    ...headers,"Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy":`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
    "X-Content-Type-Options":"nosniff",
  }});
}

async function allowed(env: ZohoOAuthEnv, user: SessionUser) {
  if (user.tenantSlug !== tenant || !["clinic_admin","super_admin"].includes(user.role)) return false;
  return Boolean(await env.DB.prepare(`SELECT 1 AS ok FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug
    WHERE u.id=? AND u.tenant_slug=? AND u.role IN ('clinic_admin','super_admin') AND t.status<>'suspended'`)
    .bind(user.id,tenant).first());
}

export async function crmOAuth(request: Request, env: ZohoOAuthEnv, user: SessionUser, fetcher:typeof fetch=(input,init)=>globalThis.fetch(input,init)) {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === crmOAuthPath + "/status") {
    try {
      if (!await allowed(env,user)) return json({available:false});
      app(env,url.origin);
      return json({available:true});
    } catch {
      return json({available:false});
    }
  }
  if (request.method !== "POST" || request.headers.get("Origin") !== url.origin) return json({error:"Forbidden"},403);
  let stage = "authorize";
  try {
    const token = sessionToken(request);
    if (!token || !await allowed(env,user)) return json({error:"Forbidden"},403);
    const cfg = app(env,url.origin);
    const sessionHash = await hash(token);
    const body = await readJsonBody(request,4096);
    if (url.pathname === crmOAuthPath + "/start") {
      if (body.share_contact !== true || Object.keys(body).length !== 1) throw new InputError("Explicit share_contact consent is required");
      if (await env.DB.prepare("SELECT 1 FROM zoho_integrations WHERE tenant_slug=? AND service='crm' AND enabled=1").bind(tenant).first()) {
        throw new ZohoError("zoho_oauth_already_connected",409);
      }
      const state = crypto.randomUUID()+crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("DELETE FROM zoho_oauth_states_v2 WHERE expires_at<=unixepoch()"),
        env.DB.prepare(`INSERT INTO zoho_oauth_states_v2(state_hash,tenant_slug,actor_id,session_hash,client_hash,expires_at)
          VALUES(?,?,?,?,?,unixepoch()+600) ON CONFLICT(tenant_slug,actor_id,session_hash)
          DO UPDATE SET state_hash=excluded.state_hash,client_hash=excluded.client_hash,expires_at=excluded.expires_at`)
          .bind(await hash(state),tenant,user.id,sessionHash,await hash(cfg.clientId)),
      ]);
      const provider = new URL("/oauth/v2/auth",us.accounts);
      provider.search = new URLSearchParams({
        client_id:cfg.clientId, redirect_uri:redirectUri, response_type:"code", access_type:"offline", prompt:"consent", state,
        scope:"ZohoCRM.modules.leads.CREATE,ZohoCRM.modules.leads.UPDATE,ZohoCRM.modules.leads.READ",
      }).toString();
      return json({authorization_url:provider.href});
    }
    if (url.pathname !== crmOAuthPath + "/complete") return json({error:"Not found"},404);
    if (typeof body.state !== "string" || !/^[a-f\d-]{72}$/u.test(body.state) ||
        (body.cancelled !== true && (typeof body.code !== "string" || !/^[A-Za-z\d._-]{8,1024}$/u.test(body.code)))) {
      throw new InputError("Invalid OAuth response");
    }
    stage = "consume_state";
    const pending = await env.DB.prepare(`DELETE FROM zoho_oauth_states_v2
      WHERE state_hash=? AND tenant_slug=? AND actor_id=? AND session_hash=? AND expires_at>unixepoch()
      RETURNING client_hash`).bind(await hash(body.state),tenant,user.id,sessionHash).first<{client_hash:string}>();
    if (!pending) throw new ZohoError("zoho_oauth_state_invalid",409);
    if (body.cancelled === true) return json({cancelled:true});
    if (pending.client_hash !== await hash(cfg.clientId) ||
        (body.location != null && body.location !== "us") ||
        (body.accountsServer != null && body.accountsServer !== us.accounts)) {
      throw new ZohoError("zoho_oauth_region_mismatch",400);
    }
    stage = "exchange_code";
    const response = await fetcher(us.accounts+"/oauth/v2/token",{
      method:"POST",redirect:"manual",signal:AbortSignal.timeout(8000),
      headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({grant_type:"authorization_code",client_id:cfg.clientId,
        client_secret:cfg.secret,code:String(body.code),redirect_uri:redirectUri}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ZohoError("zoho_oauth_exchange_failed",502);
    }
    const tokens = await providerJson(response);
    if (tokens?.api_domain !== us.api || typeof tokens.refresh_token !== "string" || !tokens.refresh_token ||
        typeof tokens.access_token !== "string" || !tokens.access_token) {
      throw new ZohoError("zoho_oauth_exchange_failed",502);
    }
    stage = "recheck_membership";
    if (!await allowed(env,user)) return json({error:"Forbidden"},403);
    stage = "save_connection";
    await saveConnection(env,tenant,"crm",{
      region:"us", config:{module:"Leads",external_id_field:"Mizan_Reference"}, share_contact:true,
      credentials:{client_id:cfg.clientId,client_secret:cfg.secret,refresh_token:tokens.refresh_token},
    },"first-link");
    return json({connected:true});
  } catch (error) {
    if (error instanceof ZohoError || error instanceof InputError) {
      return json({error:error instanceof ZohoError ? error.code : error.message},error.status);
    }
    const failure = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
      ? "timeout" : "unexpected";
    if (url.pathname === crmOAuthPath + "/complete") {
      console.warn("zoho_crm_oauth_completion_failed", {stage,failure});
    }
    return json({error:"zoho_oauth_unavailable"},503);
  }
}
