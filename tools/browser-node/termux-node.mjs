// Termux browser-node: no inbound ports, no arbitrary JS or shell commands.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { scanPublicPage } from './public-scan.mjs';
const base=path.dirname(fileURLToPath(import.meta.url));
const key=fs.readFileSync(path.join(base,'node.key'),'utf8').trim();
if(!/^[a-f0-9]{64}$/.test(key))throw Error('invalid node key');
const origin='https://mizanconsult.com';
const allowed=new Set(['example.com','mizanconsult.com','www.mizanconsult.com']);
const version='0.2.6-termux-campaign1';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const run=promisify(execFile);
const evalCode='JSON.stringify({title:document.title||"",description:document.querySelector("meta[name=description]")?.content||"",headings:Array.from(document.querySelectorAll("h1,h2")).slice(0,30).map(x=>(x.textContent||"").trim().slice(0,300))})';
const home=path.join(base,'browser-home');
fs.mkdirSync(home,{recursive:true,mode:0o700});
async function post(route,data){
  const r=await fetch(origin+'/api/browser-node/'+route,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify(data),signal:AbortSignal.timeout(12000)});
  if(!r.ok)throw Error('HTTP '+r.status);
  return r.json();
}
async function scan(value,staticOnly=false){
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash)throw Error('destination not allowed');
  if(staticOnly||!allowed.has(u.hostname)||u.pathname!=='/')return scanPublicPage(value);
  const {stdout}=await run(path.join(base,'bin','obscura'),['fetch',u.href,'--eval',evalCode],{
    timeout:25000,maxBuffer:128*1024,cwd:home,env:{HOME:home,TMPDIR:home,PATH:path.join(base,'bin')+':'+(process.env.PREFIX||'/data/data/com.termux/files/usr')+'/bin',PREFIX:process.env.PREFIX||'/data/data/com.termux/files/usr',LANG:'C.UTF-8'}
  });
  const line=stdout.trim().split(/\r?\n/).reverse().find(x=>x.trim().startsWith('{'));
  if(!line)throw Error('no browser evidence');
  const r=JSON.parse(line);
  return {title:String(r.title||'').slice(0,500),description:String(r.description||'').slice(0,1500),headings:Array.isArray(r.headings)?r.headings.slice(0,30).map(x=>String(x).slice(0,300)):[]};
}
if(process.argv[2]==='--self-test'){
  console.log(JSON.stringify(await scan('https://example.com')));
  process.exit(0);
}
// --once runs a single poll cycle and exits (for cron or a manual check);
// without it the node keeps running until it is stopped (Ctrl+C).
const once=process.argv[2]==='--once';
console.log(new Date().toISOString(),'browser node started');
let lastState='',backoff=45000;
while(true){
  try{
    const {job}=await post('poll',{version});
    if(lastState!=='online'){console.log(new Date().toISOString(),'relay connected');lastState='online';}
    backoff=45000;
    if(job){
      let body;
      try{body={id:job.id,state:'completed',result:await scan(job.url,job.staticOnly===true)};}
      catch{body={id:job.id,state:'failed'};}
      try{await post('complete',body);console.log(new Date().toISOString(),'job recorded',job.id,body.state);}
      catch{console.log(new Date().toISOString(),'job result not confirmed; no automatic retry',job.id);}
    }
  }catch(e){
    const s=String(e.message||'relay unavailable').slice(0,80);
    if(s!==lastState){console.log(new Date().toISOString(),'relay unavailable:',s);lastState=s;}
    backoff=120000;
  }
  if(once)break;
  await sleep(backoff);
}
