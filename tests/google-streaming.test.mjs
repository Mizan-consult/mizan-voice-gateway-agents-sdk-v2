import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
const compile = source => ts.transpile(source, {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext
});
const wavJs = compile(fs.readFileSync("src/lib/tts/wav.ts","utf8"));
const wavUrl = "data:text/javascript;base64,"+Buffer.from(wavJs).toString("base64");
const googleJs = compile(fs.readFileSync("src/lib/tts/google.ts","utf8"))
  .replace('from "./wav";','from "'+wavUrl+'";');
const googleUrl = "data:text/javascript;base64,"+Buffer.from(googleJs).toString("base64");
const {streamGoogleSpeech} = await import(googleUrl);
const pcm = Buffer.alloc(24000 * 2 / 2, 5);
const halfway = Math.floor(pcm.length / 2);
const frame = (chunk) => "data: "+JSON.stringify({candidates:[{content:{parts:[{inlineData:{
  mimeType:"audio/L16;codec=pcm;rate=24000",data:chunk.toString("base64")
}}]}}]})+"\\n\\n";
const encoder = new TextEncoder();
let release;
let gotFirst = false;
const upstream = new ReadableStream({
  start(controller){
    controller.enqueue(encoder.encode(frame(pcm.subarray(0,halfway)).replace(/\\n/g,"\n")));
    release=()=>{controller.enqueue(encoder.encode(frame(pcm.subarray(halfway)).replace(/\\n/g,"\n")));controller.close();};
  }
});
const packets=[];
const streaming = streamGoogleSpeech("أهلاً بيك","test-secret",{language:"ar"},
  wav => {packets.push(new Uint8Array(wav));gotFirst=true;},
  async (url,options) => {
    assert.ok(url.includes(":streamGenerateContent?alt=sse"));
    assert.equal(options.headers["x-goog-api-key"],"test-secret");
    assert.ok(!url.includes("test-secret"));
    return {ok:true,status:200,body:upstream};
  });
for(let i=0;i<20 && !gotFirst;i++)await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(gotFirst,true,"first WAV must be delivered before upstream stream ends");
release();
const stats=await streaming;
assert.ok(stats.chunks>=2);
assert.equal(stats.bytes,pcm.length);
assert.deepEqual(Buffer.concat(packets.map(packet=>Buffer.from(packet.subarray(44)))),pcm);
assert.equal(Buffer.from(packets[0].subarray(0,4)).toString(),"RIFF");
await assert.rejects(streamGoogleSpeech("hi","",{language:"en"},()=>{}),/not configured/);
console.log("PASS: Google audio frames arrive before SSE completion; PCM preserved; no credential leakage");
