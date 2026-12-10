// Limited public-page inspection for the temporary campaign. No page code runs.
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { parse } from 'parse5';
export const CAMPAIGN_UNTIL=Date.parse('2026-12-13T07:30:00Z');
const MAX=512*1024;
export function publicIPv4(ip){
  if(isIP(ip)!==4)return false;
  const [a,b,c]=ip.split('.').map(Number);
  return !(a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||
    (a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||b===0||b===88&&c===99))||
    (a===198&&(b===18||b===19||b===51&&c===100))||(a===203&&b===0&&c===113));
}
export function validatePublicUrl(value){
  if(typeof value!=='string'||value.length>512)throw Error('invalid URL');
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash||
    u.hostname.endsWith('.')||isIP(u.hostname.replace(/^\[|\]$/g,''))||!u.hostname.includes('.')||
    /\.(local|localhost|internal|lan|home|onion|test|invalid|example)$/i.test(u.hostname))
    throw Error('destination not allowed');
  return u;
}
async function request(u,deadline){
  const signal=AbortSignal.timeout(Math.max(1,deadline-Date.now()));
  const addresses=await Promise.race([lookup(u.hostname,{all:true,family:4}),new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('DNS timeout')),{once:true}))]);
  if(!addresses.length||addresses.some(x=>!publicIPv4(x.address)))throw Error('private or reserved destination');
  if(signal.aborted)throw Error('timeout');
  const ip=addresses[0].address;
  return new Promise((resolve,reject)=>{
    const req=https.request(u,{method:'GET',agent:false,family:4,autoSelectFamily:false,signal,
      lookup:(_host,options,cb)=>options?.all?cb(null,[{address:ip,family:4}]):cb(null,ip,4),
      headers:{'User-Agent':'MizanConsult-PublicSiteAudit/1.0','Accept':'text/html,application/xhtml+xml','Accept-Encoding':'identity'}},res=>{
      const status=res.statusCode||0;
      if([301,302,303,307,308].includes(status)){
        res.destroy();return resolve({redirect:res.headers.location,status});
      }
      if(status<200||status>=300||!/^text\/html\b|^application\/xhtml\+xml\b/i.test(res.headers['content-type']||'')||
        !['','identity'].includes(res.headers['content-encoding']||'')){res.destroy();return reject(Error('not a public HTML page'));}
      let size=0,parts=[];
      res.on('data',chunk=>{size+=chunk.length;if(size>MAX){res.destroy(Error('page too large'));return;}parts.push(chunk);});
      res.on('error',reject);res.on('end',()=>resolve({html:Buffer.concat(parts).toString('utf8'),status}));
    });
    req.on('error',reject);req.end();
  });
}
function evidence(html){
  const doc=parse(html),out={title:'',description:'',headings:[],canonical:'',robots:'',language:'',viewport:false,structuredData:false};
  function text(n){return n.nodeName==='#text'?n.value:(n.childNodes||[]).map(text).join('');}
  function walk(n){
    const a=Object.fromEntries((n.attrs||[]).map(x=>[x.name,x.value]));
    const tag=n.tagName;
    if(tag==='html')out.language=(a.lang||'').slice(0,40);
    if(tag==='title'&&!out.title)out.title=text(n).trim().slice(0,500);
    if(tag==='meta'&&a.name?.toLowerCase()==='description')out.description=(a.content||'').slice(0,1500);
    if(tag==='meta'&&a.name?.toLowerCase()==='robots')out.robots=(a.content||'').slice(0,250);
    if(tag==='meta'&&a.name?.toLowerCase()==='viewport')out.viewport=true;
    if(tag==='link'&&a.rel?.toLowerCase().split(/\s+/).includes('canonical'))out.canonical=(a.href||'').slice(0,500);
    if(tag==='script'&&a.type?.toLowerCase()==='application/ld+json')out.structuredData=true;
    if((tag==='h1'||tag==='h2')&&out.headings.length<30)out.headings.push(text(n).trim().slice(0,300));
    for(const child of n.childNodes||[])walk(child);
  }
  walk(doc);return out;
}
export async function scanPublicPage(value){
  if(Date.now()>=CAMPAIGN_UNTIL)throw Error('campaign ended');
  let u=validatePublicUrl(value);
  const deadline=Date.now()+15000;
  for(let i=0;i<4;i++){
    const res=await request(u,deadline);
    if(res.redirect){u=validatePublicUrl(new URL(res.redirect,u).href);continue;}
    if(typeof res.html!=='string')throw Error('redirect without location');
    return {...evidence(res.html),status:res.status,source:'public_static_html',finalUrl:u.href};
  }
  throw Error('too many redirects');
}
