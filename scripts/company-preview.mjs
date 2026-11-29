// Local acceptance environment: real portal routes, temporary SQLite, deterministic provider doubles.
import http from 'node:http';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {SqliteD1,importTs} from '../tests/helpers/runtime.mjs';

export async function startPreview(port=0) {
 const temporary=mkdtempSync(join(tmpdir(),'company-preview-'));
 const db=new SqliteD1(join(temporary,'db.sqlite'));
 for(const file of ['schema.sql',...Array.from({length:10},(_,i)=>'migration-'+String(i+1).padStart(3,'0')+'.sql'),'migration-messenger.sql'])db.apply(file);
 for(const [slug,name] of [['demo-a','منشأة ألف'],['demo-b','منشأة باء']])await db.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').bind(slug,slug,name).run();
 const {default:worker}=await importTs('src/index.ts');
 const {runCompany}=await importTs('src/lib/company.ts');
 const {createSessionResponse}=await importTs('src/lib/auth.ts');
 const local={idFromName:s=>s,get:()=>({draft:async()=> 'مسودة تجريبية للمراجعة',mcpAgentPrompt:async()=>({response:'تقرير هندسي تجريبي'})})};
 const assets=new Map([['/company.html','text/html'],['/js/company.js','application/javascript']]);
 const env={DB:db,COMPANY_THINK:local,COMPANY_PI:local,COMPANY_CODE:local,COMPANY_OPERATIONS:'enabled',META_GRAPH_VERSION:'v27.0',SESSION_SECRET:randomBytes(32).toString('hex'),CONTACT_ENC_KEY:randomBytes(32).toString('base64'),TENANT_CONFIG:{get:async()=>null},ASSETS:{fetch(req){const path=new URL(req.url).pathname;return assets.has(path)?new Response(readFileSync('public'+path),{headers:{'content-type':assets.get(path)+'; charset=utf-8'}}):new Response(null,{status:404});}}};
 const cookie=await createSessionResponse({id:'preview-admin',email:'admin@example.test',role:'super_admin',tenantSlug:'demo-a'},env);
 const originalFetch=globalThis.fetch;
 globalThis.fetch=async(url,opts)=>{
  const u=new URL(url);
  if(u.origin==='https://graph.facebook.com' && opts.headers.Authorization==='Bearer preview-token-only'){
   if(u.pathname.endsWith('/me'))return Response.json({id:'12345',name:'صفحة اختبار',category:'Business'});
   if(u.pathname.endsWith('/12345/feed'))return Response.json({id:'12345_demo'});
  }
  return Response.json({error:'Local fixture'},403);
 };
 const server=http.createServer(async(req,res)=>{
  try{
   const origin='http://127.0.0.1:'+server.address().port;
   if(req.headers.host!=='127.0.0.1:'+server.address().port){res.writeHead(403);res.end();return;}
   if(req.url==='/'){res.writeHead(302,{'Set-Cookie':cookie,Location:'/company.html'});res.end();return;}
   const parts=[];for await(const chunk of req)parts.push(chunk);
   const response=await worker.fetch(new Request(origin+req.url,{method:req.method,headers:req.headers,...(req.method==='POST'?{body:Buffer.concat(parts)}:{})}),env,{});
   res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(500);res.end('Fixture error');}
 });
 await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
 let ticking=false;
 const timer=setInterval(async()=>{if(ticking)return;ticking=true;try{await runCompany(env,new Date());}finally{ticking=false;}},1500);
 return {url:'http://127.0.0.1:'+server.address().port,async close(){clearInterval(timer);await new Promise(r=>server.close(r));while(ticking)await new Promise(r=>setTimeout(r,20));globalThis.fetch=originalFetch;rmSync(temporary,{recursive:true,force:true});}};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
 const preview=await startPreview(8788);console.log('Local company preview:',preview.url);
 process.once('SIGINT',()=>preview.close().then(()=>process.exit()));
}
