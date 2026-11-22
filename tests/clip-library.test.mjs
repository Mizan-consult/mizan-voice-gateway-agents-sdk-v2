import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {importTs} from './helpers/runtime.mjs';
const {CLIP_TEXTS, matchClipSlug, clipPool, pickClipVariant} = await importTs('src/lib/clips/registry.ts');
const {libraryClipForSpeech} = await importTs('src/lib/clips/index.ts');
assert.equal(CLIP_TEXTS.length, 70);
for (const [slug] of CLIP_TEXTS) {
  const wav = readFileSync(`public/clips/${slug}.wav`);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF', slug);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE', slug);
}
assert.equal(matchClipSlug('ثانية واحدة، خليني أشوف.'), 's01');
assert.equal(matchClipSlug('ثانية واحده خليني اشوف'), 's01');
assert.equal(matchClipSlug('صباح الخير. ميزان، مؤسسة في الإسكندرية، بنعمل مساعدين صوتيين وبرمجيات وأتمتة.'), 'q01');
assert.equal(matchClipSlug('خلاص، كده تمام.'), 'c05');
assert.equal(matchClipSlug('كلام حر مش موجود في المكتبة'), null);
assert.deepEqual(clipPool('q01'), ['q01','q01_t2','q01_t3']);
assert.deepEqual(clipPool('s15'), ['s15','c05','c05_t2','c05_t3']);
assert.deepEqual(clipPool('q09'), ['q09']);
const played = new Set();
const picks = Array.from({length:3}, () => {
  const pick = pickClipVariant('q01','call-1',played);
  played.add(pick);
  return pick;
});
assert.equal(new Set(picks).size, 3);
assert.equal(pickClipVariant('q01','call-1',played), null);
assert.equal(pickClipVariant('q01','call-x',new Set()), pickClipVariant('q01','call-x',new Set()));
const starts = new Set(['s1','s2','s3','s4','s5','s6'].map(id => pickClipVariant('q01', id, new Set())));
assert.ok(starts.size >= 2, 'rotation across calls');
const fetched = [];
const assets = {ASSETS:{fetch:async request => {
  const path = new URL(request.url).pathname;
  fetched.push(path);
  return new Response(readFileSync('public' + path));
}}};
const intro = CLIP_TEXTS.find(([slug]) => slug === 'q01')[1];
const playedAudio = new Set();
assert.equal(await libraryClipForSpeech(assets, 'call-1', 'صباح الخير. ' + intro, playedAudio), null);
assert.equal(fetched.length, 0, 'the clip would drop the greeting');
for (let take = 0; take < 3; take++) {
  assert.equal((await libraryClipForSpeech(assets, 'call-1', intro, playedAudio)).provider, 'library');
}
assert.equal(new Set(fetched).size, 3);
assert.equal(await libraryClipForSpeech(assets, 'call-1', intro, playedAudio), null);
const fallbackPage = {ASSETS:{fetch:async () => new Response('<html>' + 'x'.repeat(1024))}};
assert.equal(await libraryClipForSpeech(fallbackPage, 'call-2', intro, new Set()), null, 'a successful HTML response is not playable WAV');
console.log('PASS clip library: matching, shared pools, in-call no-repeat, cross-call rotation');
