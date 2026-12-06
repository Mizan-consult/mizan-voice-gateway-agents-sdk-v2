#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const pinned='14153fb435855943ef9c8db3c8f0b7c483e8101a';
function extract(file,source){
  const matches=rx=>[...new Set([...source.matchAll(rx)].map(m=>m[1]))].sort();
  const result={};
  if(file.startsWith('public/')&&/\.html$/.test(file)){
    result.ids=matches(/\bid=["']([A-Za-z][A-Za-z0-9_-]*)["']/g);
    result.pages=matches(/\bdata-page=["']([A-Za-z][A-Za-z0-9_-]*)["']/g);
    result.handlers=matches(/\bon(?:click|submit|change|input|keydown)=["']([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g);
    result.disabledControls=[...source.matchAll(/<(?:button|input|select|textarea)\b[^>]*\bdisabled(?:\s|=|>)[^>]*>/gi)].length;
  }
  if(/\.(html|js|ts)$/.test(file)) result.api=matches(/["'\x60](\/api\/[A-Za-z0-9_/-]+)(?=[?"'\x60$\s])/g);
  return result;
}
function snapshot(commit){
  if(!/^[a-f0-9]{40}$/i.test(commit||''))throw Error('Specify exact baseline commit SHA');
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:8*1024*1024});
  const files=git('ls-tree','-r','--name-only',commit).trim().split('\n').filter(p=>/^public\/.*\.(html|js|css)$/.test(p)||/^src\/(?:index|agent|lib\/.*)\.ts$/.test(p)&&!/^src\/lib\/(?:ui-assets|public-pages)\.ts$/.test(p));
  return {baselineCommit:commit,files:Object.fromEntries(files.map(file=>[file,extract(file,git('show',commit+':'+file))]))};
}
if(process.argv.includes('--snapshot')){
  console.log(JSON.stringify(snapshot(process.argv[process.argv.indexOf('--snapshot')+1]),null,2));process.exit(0);
}
// Derive the immutable baseline from Git rather than trusting an editable working-tree snapshot.
const baseline=snapshot(pinned);
const missing=[],disabled=[];
let inspected=0,markers=0;
for(const [file,expected] of Object.entries(baseline.files)){
  const full=path.join(root,file);
  if(!fs.existsSync(full)){missing.push(file+': file missing');continue;}
  const actual=extract(file,fs.readFileSync(full,'utf8'));inspected++;
  for(const [kind,values] of Object.entries(expected)){
    if(kind==='disabledControls'){if(actual[kind])disabled.push({file,count:actual[kind]});continue;}
    markers+=values.length;
    for(const value of values)if(!(actual[kind]||[]).includes(value))missing.push(file+' '+kind+': '+value);
  }
}
console.log(JSON.stringify({baselineCommit:baseline.baselineCommit,inspected,markers,missing,disabledControls:disabled,limitation:'Static source preservation only; not proof of authorization, rendered controls, dynamic behavior or provider functionality.'},null,2));
if(process.argv.includes('--check')&&missing.length)process.exitCode=1;
