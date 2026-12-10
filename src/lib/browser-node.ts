import { readRequestBytes } from "./request-validation";
import { redactPII } from "./crypto";
import { currentChatRole, type ChatActor } from "./runtime-context";

export interface BrowserNodeEnv {
  DB: D1Database;
  MIZAN_BROWSER_NODE_SHA256?: string;
  MIZAN_BROWSER_CAMPAIGN_UNTIL?: string;
}
const hosts = new Set(["example.com","mizanconsult.com","www.mizanconsult.com"]);
const json = (data:unknown,status=200) => Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
export function browserNodeConfigured(env:BrowserNodeEnv) {
  return /^[a-f0-9]{64}$/.test(env.MIZAN_BROWSER_NODE_SHA256??"");
}
const campaignUntil=(env:BrowserNodeEnv)=>Date.parse(env.MIZAN_BROWSER_CAMPAIGN_UNTIL??"");
export function browserCampaignActive(env:BrowserNodeEnv) {
  return browserNodeConfigured(env)&&Date.now()<campaignUntil(env);
}
const trustedHome=(u:URL)=>hosts.has(u.hostname)&&u.pathname==="/"&&!u.search&&!u.hash;
export function allowedUrl(env:BrowserNodeEnv,value:unknown) {
  if(typeof value!=="string" || value.length>512)throw Error("invalid_url");
  const url=new URL(value);
  if(url.protocol!=="https:"||url.username||url.password||url.port||url.search||url.hash||
    url.hostname.endsWith(".")||!url.hostname.includes(".")||/^\d+(\.\d+){3}$/.test(url.hostname)||
    /\.(local|localhost|internal|lan|home|onion|test|invalid|example)$/i.test(url.hostname)||
    (!trustedHome(url)&&!browserCampaignActive(env)))
    throw Error("browser_destination_not_approved");
  return url.href;
}
const authorized = async(env:BrowserNodeEnv,slug:string,actor:ChatActor) =>
  browserNodeConfigured(env)&&slug==="mizan-hq"&&actor.channel==="dashboard"&&actor.role==="platform_owner"&&
  await currentChatRole(env.DB,slug,actor)==="platform_owner";
const initialized=new WeakSet<D1Database>();
async function schema(db:D1Database) {
  if(initialized.has(db))return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS hq_browser_node(id INTEGER PRIMARY KEY CHECK(id=1),seen_at INTEGER NOT NULL,version TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS hq_browser_jobs(id TEXT PRIMARY KEY,actor_id TEXT NOT NULL,url TEXT NOT NULL,state TEXT NOT NULL,result TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS hq_browser_jobs_state ON hq_browser_jobs(state,created_at)")
  ]);
  initialized.add(db);
}
async function authenticate(request:Request,env:BrowserNodeEnv) {
  const header=request.headers.get("Authorization")??"";
  if(!browserNodeConfigured(env)||!/^Bearer [a-f0-9]{64}$/.test(header))return false;
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(header.slice(7))));
  const expected=env.MIZAN_BROWSER_NODE_SHA256!;
  let diff=0;
  for(let i=0;i<digest.length;i++)diff|=digest[i]^parseInt(expected.slice(i*2,i*2+2),16);
  return diff===0;
}
export async function browserNodeApi(request:Request,env:BrowserNodeEnv,url:URL):Promise<Response|null> {
  if(url.pathname!=="/api/browser-node/poll"&&url.pathname!=="/api/browser-node/complete")return null;
  if(request.method!=="POST")return json({error:"Method not allowed"},405);
  if(!await authenticate(request,env))return json({error:"Forbidden"},403);
  let body:Record<string,unknown>;
  try {body=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(await readRequestBytes(request,24*1024)));
    if(!body||typeof body!=="object"||Array.isArray(body))throw Error("invalid");
  }catch{return json({error:"Invalid body"},400);}
  await schema(env.DB);
  if(url.pathname.endsWith("/poll")){
    const version=typeof body.version==="string"&&/^[a-zA-Z0-9.+-]{1,64}$/.test(body.version)?body.version:"unknown";
    await env.DB.prepare("INSERT INTO hq_browser_node(id,seen_at,version) VALUES(1,unixepoch(),?) ON CONFLICT(id) DO UPDATE SET seen_at=excluded.seen_at,version=excluded.version").bind(version).run();
    await env.DB.prepare("UPDATE hq_browser_jobs SET state='expired',updated_at=unixepoch() WHERE state IN ('queued','running') AND created_at<=unixepoch()-600").run();
    const job=await env.DB.prepare(`UPDATE hq_browser_jobs SET state='running',updated_at=unixepoch()
      WHERE id=(SELECT id FROM hq_browser_jobs WHERE state='queued' AND created_at>unixepoch()-600
        AND NOT EXISTS(SELECT 1 FROM hq_browser_jobs WHERE state='running') ORDER BY created_at,id LIMIT 1)
      AND state='queued' RETURNING id,url`).first<{id:string;url:string}>();
    if(job){
      try{allowedUrl(env,job.url);}catch{
        await env.DB.prepare("UPDATE hq_browser_jobs SET state='expired',updated_at=unixepoch() WHERE id=? AND state='running'").bind(job.id).run();
        return json({job:null});
      }
    }
    return json({job:job??null});
  }
  if(typeof body.id!=="string"||!/^[-a-f0-9]{36}$/.test(body.id)||!(body.state==="completed"||body.state==="failed"))return json({error:"Invalid job"},400);
  let result:Record<string,unknown>;
  if(body.state==="completed"){
    const evidence=body.result as Record<string,unknown>|null;
    if(!evidence||typeof evidence!=="object"||Array.isArray(evidence)||typeof evidence.title!=="string"||typeof evidence.description!=="string"||
      !Array.isArray(evidence.headings)||!evidence.headings.every(x=>typeof x==="string"))return json({error:"Invalid evidence"},400);
    const job=await env.DB.prepare("SELECT url FROM hq_browser_jobs WHERE id=? AND state='running'").bind(body.id).first<{url:string}>();
    if(!job)return json({error:"Job unavailable"},409);
    const isTrusted=trustedHome(new URL(job.url));
    if(!isTrusted&&!browserCampaignActive(env))return json({error:"Campaign expired"},409);
    result={title:redactPII(evidence.title.slice(0,500)),description:redactPII(evidence.description.slice(0,1500)),
      headings:evidence.headings.slice(0,30).map(x=>redactPII((x as string).slice(0,300))),
      source:isTrusted?"android_browser":"public_static_html",
      ...(isTrusted?{}:{status:evidence.status===200?200:null,canonicalPresent:!!evidence.canonical,robots:typeof evidence.robots==="string"?redactPII(evidence.robots.slice(0,250)):"",
        language:typeof evidence.language==="string"?redactPII(evidence.language.slice(0,40)):"",viewport:evidence.viewport===true,structuredData:evidence.structuredData===true}),
      observedAt:new Date().toISOString()};
  }else result={code:"browser_execution_failed"};
  const saved=await env.DB.prepare("UPDATE hq_browser_jobs SET state=?,result=?,updated_at=unixepoch() WHERE id=? AND state='running' AND created_at>unixepoch()-600")
    .bind(body.state,JSON.stringify(result),body.id).run();
  return json({recorded:saved.meta.changes===1},saved.meta.changes===1?200:409);
}
export async function browserNodeStatus(env:BrowserNodeEnv,slug:string,actor:ChatActor) {
  if(!await authorized(env,slug,actor))throw Error("forbidden");
  await schema(env.DB);
  const row=await env.DB.prepare("SELECT seen_at,version FROM hq_browser_node WHERE id=1").first<{seen_at:number;version:string}>();
  return {connected:!!row&&row.seen_at>Math.floor(Date.now()/1000)-120,lastSeen:row?.seen_at??null,version:row?.version??null,allowedHosts:[...hosts],campaignActive:browserCampaignActive(env),campaignUntil:env.MIZAN_BROWSER_CAMPAIGN_UNTIL??null,scope:browserCampaignActive(env)?"public_https_static_metadata_and_approved_rendering":"read_only_homepage_metadata"};
}
export async function queueBrowserScan(env:BrowserNodeEnv,slug:string,actor:ChatActor,value:unknown) {
  const url=allowedUrl(env,value);
  const status=await browserNodeStatus(env,slug,actor);
  if(!status.connected)return {state:"node_offline",lastSeen:status.lastSeen};
  const id=crypto.randomUUID();
  const previous=await env.DB.prepare("SELECT id,state FROM hq_browser_jobs WHERE actor_id=? AND url=? AND created_at>unixepoch()-120 AND state IN ('queued','running','completed') ORDER BY created_at DESC LIMIT 1")
    .bind(actor.sender,url).first<{id:string;state:string}>();
  if(previous)return previous;
  const result=await env.DB.prepare(`INSERT INTO hq_browser_jobs(id,actor_id,url,state,created_at,updated_at)
    SELECT ?,?,?,'queued',unixepoch(),unixepoch() WHERE
    (SELECT COUNT(*) FROM hq_browser_jobs WHERE state IN ('queued','running') AND created_at>unixepoch()-600)<3
    AND (SELECT COUNT(*) FROM hq_browser_jobs WHERE created_at>unixepoch()-3600)<20`)
    .bind(id,actor.sender,url).run();
  return result.meta.changes===1?{id,state:"queued"}:{state:"browser_busy"};
}
export async function browserScanStatus(env:BrowserNodeEnv,slug:string,actor:ChatActor,id:string) {
  if(!await authorized(env,slug,actor))throw Error("forbidden");
  await schema(env.DB);
  const job=await env.DB.prepare("SELECT id,url,state,result,created_at,updated_at FROM hq_browser_jobs WHERE actor_id=? AND id=?")
    .bind(actor.sender,id).first<{id:string;url:string;state:string;result:string|null;created_at:number;updated_at:number}>();
  if(!job)return {state:"not_found"};
  const expired=["queued","running"].includes(job.state)&&job.created_at<=Math.floor(Date.now()/1000)-600;
  return {...job,state:expired?"expired":job.state,result:job.result?JSON.parse(job.result):null};
}
