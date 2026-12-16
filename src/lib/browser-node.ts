import { readRequestBytes } from "./request-validation";
import { redactPII } from "./crypto";
import { storedReportHtml } from "./report-files";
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
export async function browserNodeApi(request:Request,env:BrowserNodeEnv,url:URL,wakeCustomer?:(id:string)=>Promise<void>):Promise<Response|null> {
  const report=await campaignReportApi(request,env,url);
  if(report)return report;
  if(url.pathname!=="/api/browser-node/poll"&&url.pathname!=="/api/browser-node/complete")return null;
  if(request.method!=="POST")return json({error:"Method not allowed"},405);
  if(!await authenticate(request,env))return json({error:"Forbidden"},403);
  let body:Record<string,unknown>;
  try {body=JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(await readRequestBytes(request,24*1024)));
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
      AND state='queued' RETURNING id,url,actor_id`).first<{id:string;url:string;actor_id:string}>();
    if(job){
      try{allowedUrl(env,job.url);}catch{
        await env.DB.prepare("UPDATE hq_browser_jobs SET state='expired',updated_at=unixepoch() WHERE id=? AND state='running'").bind(job.id).run();
        return json({job:null});
      }
    }
    return json({job:job?{id:job.id,url:job.url,staticOnly:job.actor_id.startsWith("messenger:")}:null});
  }
  if(typeof body.id!=="string"||!/^[-a-f0-9]{36}$/.test(body.id)||!(body.state==="completed"||body.state==="failed"))return json({error:"Invalid job"},400);
  const job=await env.DB.prepare("SELECT url,actor_id FROM hq_browser_jobs WHERE id=? AND state='running'").bind(body.id).first<{url:string;actor_id:string}>();
  if(!job)return json({error:"Job unavailable"},409);
  const campaignJob=job.actor_id.startsWith("messenger:");
  let result:Record<string,unknown>;
  if(body.state==="completed"){
    const evidence=body.result as Record<string,unknown>|null;
    if(!evidence||typeof evidence!=="object"||Array.isArray(evidence)||typeof evidence.title!=="string"||typeof evidence.description!=="string"||
      !Array.isArray(evidence.headings)||!evidence.headings.every(x=>typeof x==="string"))return json({error:"Invalid evidence"},400);
    const isTrusted=!campaignJob&&trustedHome(new URL(job.url));
    if(!isTrusted&&!browserCampaignActive(env))return json({error:"Campaign expired"},409);
    result={title:redactPII(evidence.title.slice(0,500)),description:redactPII(evidence.description.slice(0,1500)),
      headings:evidence.headings.slice(0,30).map(x=>redactPII((x as string).slice(0,300))),
      source:isTrusted?"android_browser":"public_static_html",
      ...(isTrusted?{}:{status:typeof evidence.status==="number"&&evidence.status>=200&&evidence.status<300?evidence.status:null,finalUrl:allowedUrl(env,evidence.finalUrl),canonicalPresent:!!evidence.canonical,robots:typeof evidence.robots==="string"?redactPII(evidence.robots.slice(0,250)):"",
        language:typeof evidence.language==="string"?redactPII(evidence.language.slice(0,40)):"",viewport:evidence.viewport===true,structuredData:evidence.structuredData===true}),
      observedAt:new Date().toISOString()};
  }else result={code:"browser_execution_failed"};
  const saved=await env.DB.prepare("UPDATE hq_browser_jobs SET state=?,result=?,updated_at=unixepoch() WHERE id=? AND state='running' AND created_at>unixepoch()-600")
    .bind(body.state,JSON.stringify(result),body.id).run();
  if(saved.meta.changes===1&&campaignJob&&wakeCustomer){
    try{await wakeCustomer(job.actor_id.slice("messenger:".length));}catch{/* Existing queue recovery also picks up the original message. */}
  }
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

type CampaignEvidence={title:string;description:string;headings:string[];status:number|null;finalUrl:string;canonicalPresent:boolean;robots:string;language:string;viewport:boolean;structuredData:boolean;observedAt:string;source:string};
type CampaignRow={id:string;url:string;state:string;result:string|null;created_at:number;updated_at:number};
const clean=(s:string,max=500)=>s.replace(/[\r\n\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g," ").replace(/[<>\[\]\\`*_#]/g," ").replace(/\s+/g," ").trim().slice(0,max);
const downloadOrigin="https://mizanconsult.com";
const linksFor=(id:string)=>({report:downloadOrigin+"/api/browser-report/"+id+"/report",llms:downloadOrigin+"/api/browser-report/"+id+"/llms.txt"});
function observedReport(row:CampaignRow,e:CampaignEvidence){
  const found=(v:boolean)=>v?"موجود في HTML":"لم يظهر في HTML المفحوص";
  const checks=[
    ["عنوان الصفحة",!!e.title,"اكتب عنوانًا واضحًا يعبر عن الخدمة."],
    ["الوصف التعريفي",!!e.description,"أضف وصفًا دقيقًا ومختصرًا للصفحة."],
    ["عناوين المحتوى",e.headings.length>0,"نظّم الصفحة بعناوين وصفية واضحة."],
    ["Canonical",e.canonicalPresent,"راجع الرابط الأساسي للصفحة."],
    ["Viewport",e.viewport,"أضف إعداد viewport مناسبًا للموبايل."],
    ["JSON-LD",e.structuredData,"راجع إضافة بيانات منظمة مطابقة لمحتوى الموقع."]
  ] as const;
  const report=["الموقع المفحوص: "+e.finalUrl,"وقت الفحص: "+e.observedAt,"حالة HTTP: "+String(e.status??"غير محددة"),
    "## النتائج المرصودة",...checks.map(([label,ok])=>label+" · "+found(ok)),
    "## المعلومات المستخرجة", "العنوان: "+(e.title||"غير موجود"),"الوصف: "+(e.description||"غير موجود"),"اللغة: "+(e.language||"غير محددة"),"Robots meta: "+(e.robots||"لم يظهر"),
    ...(e.headings.length?["العناوين: "+e.headings.map(x=>clean(x,150)).join(" | ")]:[]),
    "## أولويات التحسين",...checks.filter(([,ok])=>!ok).map(([,,action])=>action),
    "راجع ملف llms.txt المقترح قبل رفعه إلى جذر الموقع، وأضف الصفحات المهمة بعد التحقق منها.",
    "## حدود الفحص","هذه معاينة أولية للـHTML العام لصفحة واحدة، بدون تشغيل JavaScript أو قياس سرعة المتصفح أو ترتيب نتائج البحث أو ضمان ظهور في نماذج الذكاء الاصطناعي."].join("\n");
  const title=clean(e.title)||new URL(e.finalUrl).hostname;
  const summary=clean(e.description,1000);
  const safeLink=e.finalUrl.replace(/[()<>\s]/g,c=>encodeURIComponent(c));
  const llms=["# "+title,summary?"> "+summary:"","## Pages","- [Scanned public page]("+safeLink+")"+(summary?": "+summary:"")].filter(Boolean).join("\n\n")+"\n";
  const l=linksFor(row.id);
  const missing=checks.filter(([,ok])=>!ok).map(([label])=>label);
  const reply=["فحصت الصفحة العامة لموقعك: "+new URL(e.finalUrl).hostname,
    "اللي ظهر في الفحص: "+checks.filter(([,ok])=>ok).length+" من 6 عناصر تقنية موجودة (مش درجة SEO).",
    missing.length?"نقاط للمراجعة: "+missing.join("، "):"العناصر الستة ظهرت في HTML، لكن ده مش تقييم شامل.",
    "تقرير ميزان: "+l.report,"ملف llms.txt المقترح: "+l.llms,
    "الملف مسودة مبنية على الصفحة المفحوصة؛ راجعها قبل نشرها. الروابط متاحة لمدة 7 أيام. الفحص لا يقيس ترتيب البحث أو يضمن الظهور في الذكاء الاصطناعي."].join("\n\n");
  return {report,llms,reply};
}
export async function campaignReply(env:BrowserNodeEnv,messageId:string,text:string):Promise<{pending:true}|{text:string}|null> {
  if(!browserNodeConfigured(env)||!/^[-a-f0-9]{36}$/.test(messageId))return null;
  const actor="messenger:"+messageId;
  const candidates=[...new Set(text.match(/https?:\/\/[^\s<>]+|\bwww\.[^\s<>]+/gi)??[])];
  if(candidates.length!==1)return null;
  if(!browserCampaignActive(env))return null;
  let url:string;
  try{
    const candidate=candidates[0].replace(/[),.!،؛]+$/,"");
    url=allowedUrl(env,candidate.replace(/^http:\/\//i,"https://").replace(/^www\./i,"https://www."));
  }catch{return {text:"أقدر أفحص رابط HTTPS عام واحد فقط، بدون بيانات دخول أو معاملات خاصة في الرابط."};}
  await schema(env.DB);
  const find=()=>env.DB.prepare("SELECT id,url,state,result,created_at,updated_at FROM hq_browser_jobs WHERE actor_id=? ORDER BY created_at DESC LIMIT 1").bind(actor).first<CampaignRow>();
  let row=await find();
  if(!row){
    const online=await env.DB.prepare("SELECT seen_at FROM hq_browser_node WHERE id=1 AND seen_at>unixepoch()-120 AND version='0.2.6-termux-campaign1'").first();
    if(!online)return {text:"أداة فحص المواقع مش متصلة حاليًا، وبالتالي مقدرش أقدم تحليل فعلي من غير فحص. ابعت الرابط مرة تانية لما الخدمة ترجع."};
    const id=crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO hq_browser_jobs(id,actor_id,url,state,created_at,updated_at)
      SELECT ?,?,?,'queued',unixepoch(),unixepoch() WHERE NOT EXISTS(SELECT 1 FROM hq_browser_jobs WHERE actor_id=?)
      AND (SELECT COUNT(*) FROM hq_browser_jobs WHERE state IN ('queued','running') AND created_at>unixepoch()-600)<3
      AND (SELECT COUNT(*) FROM hq_browser_jobs WHERE created_at>unixepoch()-3600)<20`).bind(id,actor,url,actor).run();
    row=await find();
    if(!row)return {text:"أداة الفحص مشغولة حاليًا. ابعت الرابط مرة تانية بعد شوية."};
  }
  if(row.state==="completed"&&row.result){
    const e=JSON.parse(row.result) as CampaignEvidence;
    if(e.source==="public_static_html"&&e.finalUrl&&e.status)return {text:observedReport(row,e).reply};
  }
  if(["queued","running"].includes(row.state)&&row.created_at>Math.floor(Date.now()/1000)-600)return {pending:true};
  return {text:"حاولت أفحص الموقع لكن مقدرتش أستخرج بيانات مؤكدة. ممكن يكون الموقع غير متاح أو بيحتاج JavaScript أو منع الفحص. مش هقدّم تقرير تخميني."};
}
async function campaignReportApi(request:Request,env:BrowserNodeEnv,url:URL):Promise<Response|null>{
  const match=url.pathname.match(/^\/api\/browser-report\/([a-f0-9-]{36})\/(report|llms\.txt)$/);
  if(!match)return null;
  if(request.method!=="GET")return json({error:"Method not allowed"},405);
  if(!browserNodeConfigured(env))return json({error:"Not found"},404);
  await schema(env.DB);
  const row=await env.DB.prepare("SELECT id,url,state,result,created_at,updated_at FROM hq_browser_jobs WHERE id=? AND actor_id LIKE 'messenger:%' AND state='completed' AND updated_at>unixepoch()-604800").bind(match[1]).first<CampaignRow>();
  if(!row?.result)return json({error:"Not found"},404);
  const e=JSON.parse(row.result) as CampaignEvidence;
  if(e.source!=="public_static_html"||!e.finalUrl||!e.status)return json({error:"Not found"},404);
  const {report,llms}=observedReport(row,e);
  const headers={"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","X-Robots-Tag":"noindex, nofollow","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"};
  return match[2]==="llms.txt"?new Response(llms,{headers:{...headers,"Content-Type":"text/plain; charset=utf-8","Content-Disposition":'attachment; filename="llms.txt"'}}):
    new Response(storedReportHtml({title:"تحليل أولي للموقع",result:report,recordId:row.id,createdAt:row.updated_at}),{headers:{...headers,"Content-Type":"text/html; charset=utf-8"}});
}

/** Only a completed report belonging to this verified conversation can be discussed. */
export async function customerCampaignContext(env:BrowserNodeEnv,tenant:string,channel:string,revision:string,thread:string,currentMessage:string) {
  if(tenant!=="mizan-hq"||!browserNodeConfigured(env))return [];
  await schema(env.DB);
  const rows=await env.DB.prepare(`SELECT j.id,j.url,j.state,j.result,j.created_at,j.updated_at
    FROM hq_browser_jobs j JOIN customer_messages m ON j.actor_id='messenger:'||m.id
    WHERE m.tenant_slug=? AND m.channel_id=? AND m.channel_revision=? AND m.thread_id=?
    AND m.id<>? AND m.state='accepted' AND m.receipt_id IS NOT NULL
    AND m.rowid < (SELECT rowid FROM customer_messages WHERE id=? AND tenant_slug=?)
    AND j.state='completed' AND j.updated_at>unixepoch()-604800
    ORDER BY j.updated_at DESC LIMIT 3`)
    .bind(tenant,channel,revision,thread,currentMessage,currentMessage,tenant).all<CampaignRow>();
  return rows.results.flatMap(row=>{
    try{
      const evidence=JSON.parse(row.result??"null") as CampaignEvidence;
      if(!evidence||evidence.source!=="public_static_html"||!evidence.finalUrl||!evidence.status)return [];
      return [{reportId:row.id,observedAt:evidence.observedAt,report:observedReport(row,evidence).report,links:linksFor(row.id)}];
    }catch{return [];}
  });
}
