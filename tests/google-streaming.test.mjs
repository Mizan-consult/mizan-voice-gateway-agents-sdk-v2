import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { importTs } from "./helpers/runtime.mjs";
const compile = source => ts.transpile(source, {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext
});
const wavJs = compile(fs.readFileSync("src/lib/tts/wav.ts","utf8"));
const wavUrl = "data:text/javascript;base64,"+Buffer.from(wavJs).toString("base64");
const googleJs = compile(fs.readFileSync("src/lib/tts/google.ts","utf8"))
  .replace('from "./wav";','from "'+wavUrl+'";');
const googleUrl = "data:text/javascript;base64,"+Buffer.from(googleJs).toString("base64");
const {streamGoogleSpeech,synthesizeGoogleSpeech} = await import(googleUrl);
const legacyOptions = {language:"ar", model:"gemini-2.5-flash-preview-tts"};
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
const streaming = streamGoogleSpeech("أهلاً بيك","test-secret",legacyOptions,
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

const delta = Buffer.alloc(240, 4);
const interactionsPackets = [];
const audioEvent = "data: " + JSON.stringify({
  event_type: "step.delta", delta: { type: "audio", data: delta.toString("base64") }
}) + "\n\n";
const completedEvent = 'data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n';
await streamGoogleSpeech("مساء الخير", "test-secret", { language: "ar", model: "gemini-3.8-flash-lite-tts" },
  wav => interactionsPackets.push(Buffer.from(wav).subarray(44)),
  async (url, options) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/interactions");
    const request = JSON.parse(options.body);
    assert.equal(request.store, false);
    assert.equal(request.stream, true);
    assert.deepEqual(request.response_format, {type:"audio"});
    assert.equal(request.generation_config.speech_config[0].voice, "Kore");
    assert.equal(request.input[0].content[0].text, "مساء الخير");
    assert.match(request.input[0].content[0].annotations[0].style, /Cairo Egyptian/);
    return new Response(audioEvent + completedEvent);
  });
assert.deepEqual(Buffer.concat(interactionsPackets), delta);

await assert.rejects(
  streamGoogleSpeech("hi", "test-secret", {language:"en"}, () => {},
    async () => new Response(audioEvent)),
  /ended before completion/
);

const buffered = await synthesizeGoogleSpeech("hi", "test-secret", {language:"en"}, async (url, options) => {
  assert.match(url, /\/interactions$/);
  const request = JSON.parse(options.body);
  assert.equal(request.model, "gemini-3.8-flash-lite-tts");
  assert.equal(request.stream, false);
  assert.deepEqual(request.response_format, {type:"audio"});
  return Response.json({steps:[{type:"model_output",content:[{
    type:"audio",data:delta.toString("base64"),mime_type:"audio/l16"
  }]}]});
});
assert.deepEqual(Buffer.from(buffered.audio).subarray(44), delta);

const chirpPackets = [];
const chirp = {url:"https://tts.example.test/v1/speech", token:"bridge-token"};
await streamGoogleSpeech("مساء الخير", "gemini-do-not-forward", {language:"ar",chirp},
  wav => chirpPackets.push(Buffer.from(wav).subarray(44)), async (url, options) => {
    assert.equal(url, chirp.url);
    assert.equal(options.headers.Authorization, "Bearer bridge-token");
    assert.equal(options.headers["x-goog-api-key"], undefined);
    assert.deepEqual(JSON.parse(options.body), {text:"مساء الخير",language:"ar"});
    const body = new ReadableStream({start(controller) {
      controller.enqueue(delta.subarray(0, 3));
      controller.enqueue(delta.subarray(3));
      controller.close();
    }});
    return new Response(body, {headers:{"content-type":"application/octet-stream"}});
  });
assert.deepEqual(Buffer.concat(chirpPackets), delta);

await assert.rejects(streamGoogleSpeech("hi", "test-secret", {language:"en"}, () => {
  assert.fail("a redirect must not be followed");
}, async (_url, init) => {
  assert.equal(init.redirect, "manual");
  return new Response(null, {status:307, headers:{Location:"https://unexpected.example/"}});
}), /Google streaming TTS HTTP 307/);

await assert.rejects(streamGoogleSpeech("hi", "test-secret", {language:"en"}, () => {}, async () => {
  throw new TypeError("Cannot perform I/O on behalf of a different request. test-secret");
}), {message:"Google streaming TTS request interrupted (Worker I/O context)"});

const abort = new AbortController();
const cancelled = streamGoogleSpeech("hi", "test-secret", {language:"en",signal:abort.signal}, () => {
  assert.fail("cancelled synthesis produced audio");
}, async (_url, {signal}) => new Response(new ReadableStream({start(controller) {
  signal.addEventListener("abort", () => controller.error(signal.reason), {once:true});
}})));
abort.abort();
await assert.rejects(cancelled, {name:"AbortError"});

// Response headers and SSE keepalives must not satisfy the first-audio deadline.
await assert.rejects(
  streamGoogleSpeech("hi", "test-secret", { language: "en", firstAudioTimeoutMs: 15 }, () => {
    assert.fail("no audio was produced");
  }, async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": keepalive\n\n"));
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    }
  }))),
  /timed out before first audio/
);

const { synthesizeSpeech } = await importTs("src/lib/tts/index.ts");
const providers = [];
const result = await synthesizeSpeech(
  { GOOGLE_TTS_API_KEY: "google-test", ELEVENLABS_TTS_KEY: "eleven-test" },
  { text: "مرحبا", language: "ar", voice: { voice_id: "test", model_id: "eleven_turbo_v2_5" } },
  {
    afterGoogleStream: true,
    timeoutMs: 150,
    fetcher: async (url) => {
      providers.push(String(url));
      return new Response(Buffer.alloc(120), { headers: { "content-type": "audio/mpeg" } });
    }
  }
);
assert.equal(result.provider, "elevenlabs");
assert.equal(providers.length, 1);
assert.match(providers[0], /^https:\/\/api\.elevenlabs\.io\//);
assert.ok(Number.isFinite(result.providerMs));
const disabled = await synthesizeSpeech(
  { ELEVENLABS_TTS_ENABLED:"false", GOOGLE_TTS_API_KEY:"google-test",
    ELEVENLABS_TTS_KEY:"unavailable-billing-account", TTS_PROVIDER:"elevenlabs",
    TTS_FALLBACK_PROVIDER:"elevenlabs" },
  { text:"مرحبا",language:"ar",voice:{voice_id:"test",model_id:"eleven_v4_turbo"} },
  { fetcher:async url=>{
    assert.match(String(url),/^https:\/\/generativelanguage\.googleapis\.com\//);
    return Response.json({steps:[{type:"model_output",content:[{
      type:"audio",data:delta.toString("base64"),mime_type:"audio/l16"
    }]}]});
  }}
);
assert.equal(disabled.provider,"google");
assert.equal(disabled.attempts.length,1);

console.log("PASS: Google PCM streams through both endpoints, the first-audio deadline is enforced, and fallback tries the independent provider first");
