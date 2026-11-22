import assert from 'node:assert/strict';
import fs from 'node:fs';
import {importTs} from './helpers/runtime.mjs';
const {CLIP_TEXTS, matchClipSlug, clipPool, pickClipVariant} = await importTs('src/lib/clips/registry.ts');
const {libraryClipForSpeech} = await importTs('src/lib/clips/index.ts');
assert.equal(CLIP_TEXTS.length, 70);
assert.equal(matchClipSlug('تمام، اسمك ورقمك معانا، وهنكلمك في أقرب وقت.'), null, 'missing s20 is not advertised as a recording');
assert.deepEqual(
  CLIP_TEXTS.map(([slug]) => `${slug}.wav`).sort(),
  fs.readdirSync('public/clips').filter(name => name.endsWith('.wav')).sort(),
  'every deployed recording is registered exactly once'
);
assert.equal(matchClipSlug('ثانية واحدة، خليني أشوف.'), 's01');
assert.equal(matchClipSlug('ثانية واحده خليني اشوف'), 's01');
assert.equal(matchClipSlug('صباح الخير. ميزان، مؤسسة في الإسكندرية، بنعمل مساعدين صوتيين وبرمجيات وأتمتة.'), 'q01');
assert.equal(matchClipSlug('خلاص، كده تمام.'), 'c05');
assert.equal(matchClipSlug('كلام حر مش موجود في المكتبة'), null);
assert.deepEqual(clipPool('q01'), ['q01','q01_t2','q01_t3']);
assert.deepEqual(clipPool('s15'), ['s15','c05','c05_t2','c05_t3']);
assert.deepEqual(clipPool('q09'), ['q09']);
const played = new Set();
const picks = Array.from({length: 3}, () => {
  const variant = pickClipVariant('q01','call-1',played);
  assert.ok(variant);
  played.add(variant);
  return variant;
});
assert.equal(new Set(picks).size, 3);
assert.equal(pickClipVariant('q01','call-1',played), null);
assert.equal(pickClipVariant('q01','call-x',new Set()), pickClipVariant('q01','call-x',new Set()));
const starts = new Set(['s1','s2','s3','s4','s5','s6'].map(id => pickClipVariant('q01', id, new Set())));
assert.ok(starts.size >= 2, 'rotation across calls');

// Every text, including alternate takes, must resolve to a pool containing it.
for (const [filename, text] of CLIP_TEXTS) {
  const slug = matchClipSlug(text);
  assert.ok(slug && clipPool(slug).includes(filename), filename);
  const wav = fs.readFileSync(`public/clips/${filename}.wav`);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF", filename);
  assert.equal(wav.toString("ascii", 8, 12), "WAVE", filename);
}

// Exercise the actual loader: tenant isolation, deployed assets and exhaustion.
const requests = [];
const assets = {fetch: async request => {
  requests.push(new URL(request.url).pathname);
  return new Response(fs.readFileSync("public" + requests.at(-1)));
}};
const sentence = 'ثانية واحدة، خليني أشوف.';
const playedAudio = new Set();
assert.equal(await libraryClipForSpeech({ASSETS: assets}, 'salon-nour', 'same-id', sentence, playedAudio), null);
assert.equal(await libraryClipForSpeech({ASSETS: assets}, '', 'same-id', sentence, playedAudio), null);
assert.equal(await libraryClipForSpeech({ASSETS: assets}, 'mizan-hq', '', sentence, playedAudio), null);
assert.equal(await libraryClipForSpeech({}, 'mizan-hq', 'same-id', sentence, playedAudio), null);
assert.equal(await libraryClipForSpeech({ASSETS: assets}, 'mizan-hq', 'same-id', 'صباح الخير. ' + sentence, playedAudio), null);
assert.equal(requests.length, 0, 'ineligible calls and replies with extra words do not read HQ assets');
for (let i = 0; i < 3; i++) {
  const result = await libraryClipForSpeech({ASSETS: assets}, 'mizan-hq', 'same-id', sentence, playedAudio);
  assert.equal(result?.provider, 'library');
  assert.equal(result?.mimeType, 'audio/wav');
}
assert.equal(new Set(requests).size, 3, 'each alternate recording is played once');
assert.equal(await libraryClipForSpeech({ASSETS: assets}, 'mizan-hq', 'same-id', sentence, playedAudio), null);
assert.equal(requests.length, 3, 'exhaustion falls back to live synthesis');

// Failed assets do not consume a take, and never fall back to a network URL.
const retryPlayed = new Set();
let fail = true;
const retried = [];
const recoveringAssets = {fetch: async request => {
  retried.push(new URL(request.url).pathname);
  return fail ? new Response(null, {status: 404}) : new Response(fs.readFileSync('public' + retried.at(-1)));
}};
assert.equal(await libraryClipForSpeech({ASSETS: recoveringAssets}, 'mizan-hq', 'retry-call', sentence, retryPlayed), null);
fail = false;
assert.equal((await libraryClipForSpeech({ASSETS: recoveringAssets}, 'mizan-hq', 'retry-call', sentence, retryPlayed))?.provider, 'library');
assert.equal(retried[0], retried[1]);
assert.equal(await libraryClipForSpeech({ASSETS: {fetch: async () => {throw new Error('unavailable');}}}, 'mizan-hq', 'throw-call', sentence, new Set()), null);
assert.equal(await libraryClipForSpeech({ASSETS: {fetch: async () => new Response(new Uint8Array(20))}}, 'mizan-hq', 'small-call', sentence, new Set()), null);
assert.equal(await libraryClipForSpeech({ASSETS: {fetch: async () => new Response('<html>' + 'x'.repeat(1200))}}, 'mizan-hq', 'html-call', sentence, new Set()), null);
console.log('PASS clip library: all 70 assets, canonical groups, rotation, tenant isolation, loader failures and live fallback');
