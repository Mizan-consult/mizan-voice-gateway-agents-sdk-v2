import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
const compile = source => ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext});
const dataUrl = source => "data:text/javascript;base64,"+Buffer.from(source).toString("base64");
const wav = dataUrl(compile(fs.readFileSync("src/lib/tts/wav.ts","utf8")));
const mod = dataUrl(compile(fs.readFileSync("src/lib/tts/kemetone.ts","utf8")).replace('from "./wav";','from "'+wav+'";'));
const {kemetoneCanSpeak,streamKemetoneSpeech,warmKemetone} = await import(mod);
const text = "أَهْلًا بِيك.";
assert.equal(kemetoneCanSpeak(text,"ar"),true);
for(const s of ["hello","أهلا CRM","رقم 123","أ".repeat(181)]) assert.equal(kemetoneCanSpeak(s,"ar"),false);
assert.equal(kemetoneCanSpeak(text,"en"),false);
const headers = {"content-type":"application/octet-stream","x-audio-sample-rate":"24000","x-audio-channels":"1","x-audio-format":"pcm_s16le"};
const pcm=Buffer.from([1,2,3,4,5,6,7,8]);
const frames=[];
const options={firstAudioTimeoutMs:1000,timeoutMs:3000};
const result=await streamKemetoneSpeech(text,"test-key",options,w=>frames.push(Buffer.from(w)),async(url,init)=>{
  assert.match(url,/\.development\.catalystappsail\.com\/v1\/tts$/);
  assert.equal(init.headers.Authorization,"Bearer test-key");
  assert.equal(init.redirect,"error");
  assert.deepEqual(JSON.parse(init.body),{text,stream:true});
  return new Response(new ReadableStream({start(c){c.enqueue(pcm.subarray(0,3));c.enqueue(pcm.subarray(3));c.close();}}),{headers});
});
assert.equal(result.bytes,pcm.length);
assert.deepEqual(Buffer.concat(frames.map(w=>w.subarray(44))),pcm);
assert.equal(frames[0].readUInt32LE(24),24000);
await assert.rejects(streamKemetoneSpeech(text,"key",options,()=>{},async()=>new Response(null,{status:429})),/KemeTone HTTP 429/);
await assert.rejects(streamKemetoneSpeech(text,"key",options,()=>{},async()=>new Response(pcm)),/invalid audio format/);
await assert.rejects(streamKemetoneSpeech(text,"key",options,()=>{},async()=>new Response(pcm.subarray(0,3),{headers})),/incomplete audio/);
await warmKemetone(async(url,init)=>{assert.match(url,/\/health$/);assert.equal(init.headers,undefined);return new Response("{}");});

// The startup timeout is no longer the deadline after the first PCM arrives.
const delayed = (init, delay) => new ReadableStream({
  start(c) {
    c.enqueue(pcm.subarray(0,4));
    const timer=setTimeout(()=>{c.enqueue(pcm.subarray(4));c.close();},delay);
    init.signal.addEventListener("abort",()=>{clearTimeout(timer);try{c.error(new Error("aborted"));}catch{}},{once:true});
  }
});
const longFrames=[];
await streamKemetoneSpeech(text,"key",{firstAudioTimeoutMs:20,timeoutMs:500,idleTimeoutMs:300},
  w=>longFrames.push(Buffer.from(w).subarray(44)),
  async(_,init)=>new Response(delayed(init,80),{headers}));
assert.deepEqual(Buffer.concat(longFrames),pcm);
await assert.rejects(streamKemetoneSpeech(text,"key",{firstAudioTimeoutMs:100,timeoutMs:500,idleTimeoutMs:20},
  ()=>{},async(_,init)=>new Response(delayed(init,150),{headers})),/audio stalled/);
const abort = new AbortController();
await assert.rejects(streamKemetoneSpeech(text,"key",{firstAudioTimeoutMs:100,timeoutMs:500,idleTimeoutMs:300,signal:abort.signal},
  ()=>abort.abort(new Error("caller interrupted")),async(_,init)=>new Response(delayed(init,100),{headers})),/caller interrupted/);


// Cold start 503 is retried, but authentication failures never are.
let tries=0;
const retried=[];
await streamKemetoneSpeech(text,"key",{firstAudioTimeoutMs:4000,timeoutMs:5000},
  w=>retried.push(Buffer.from(w).subarray(44)),async()=>{
    tries++;
    return tries===1 ? new Response(null,{status:503}) : new Response(pcm,{headers});
  });
assert.equal(tries,2);
assert.deepEqual(Buffer.concat(retried),pcm);
tries=0;
await assert.rejects(streamKemetoneSpeech(text,"key",options,()=>{},async()=>{
  tries++;return new Response(null,{status:401});
}),/HTTP 401/);
assert.equal(tries,1);

console.log("KemeTone streaming tests passed");
