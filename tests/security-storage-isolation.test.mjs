// Focused regression for tenant isolation of the KV configuration cache and
// the optional R2 TTS archive: one tenant's cached config or stored clip is
// never served to another tenant, even with a matching identifier.
import assert from 'node:assert/strict';
import {memoryDb, now} from './security-helpers.mjs';
import {bundleModule} from './reliability-helpers.mjs';

// Bundled with esbuild: glassbox-tts uses parameter properties, which Node's
// type stripping does not support.
const {resolveTenant, resolveTenantByDomain, invalidateTenantCache} = await bundleModule('src/lib/tenant.ts');
const {getTtsClip, expireTtsClips} = await bundleModule('src/lib/glassbox-tts.ts');

function memoryKv() {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); },
  };
}

const {d1} = memoryDb();
d1.prepare(`INSERT INTO tenants(slug,name,status,domain) VALUES
  ('alpha','Alpha','active','alpha.example.test'),
  ('beta','Beta','active','beta.example.test')`).bind().run();
const kv = memoryKv();
const env = {DB: d1, TENANT_CONFIG: kv};

// Cache keys are tenant scoped: resolving one tenant never returns another's.
assert.equal((await resolveTenant('alpha', env)).name, 'Alpha');
assert.equal((await resolveTenant('beta', env)).name, 'Beta');
assert.ok(kv.store.has('tenant:alpha') && kv.store.has('tenant:beta'));
assert.equal((await resolveTenant('alpha', env)).name, 'Alpha');

// A cached domain record must not outlive a suspension.
assert.equal((await resolveTenantByDomain('alpha.example.test', env)).slug, 'alpha');
kv.store.set('domain:suspended.example.test', JSON.stringify({slug: 'beta', name: 'Beta', status: 'suspended'}));
assert.equal(await resolveTenantByDomain('suspended.example.test', env), null);

// Invalidation drops every cached entry for exactly that tenant.
await invalidateTenantCache('alpha', 'alpha.example.test', env);
assert.ok(!kv.store.has('tenant:alpha') && !kv.store.has('domain:alpha.example.test'));
assert.ok(kv.store.has('tenant:beta'), 'other tenant cache untouched');

// ---- Optional R2 TTS archive -------------------------------------------
const objects = new Map();
const bucket = {
  async put(key, body, options) { objects.set(key, {body, httpMetadata: options?.httpMetadata}); },
  async get(key) { return objects.get(key) ?? null; },
  async delete(key) { objects.delete(key); },
};
const audio = new Uint8Array([82, 73, 70, 70]);
objects.set('glassbox-tts/alpha/sess1/clip1', {body: audio, httpMetadata: {contentType: 'audio/wav'}});
await d1.batch([
  d1.prepare(`INSERT INTO call_sessions(id,tenant_slug,direction,call_status,started_at) VALUES('sess1','alpha','inbound','active',?)`).bind(now()),
  d1.prepare(`INSERT INTO glassbox_tts_policy(tenant_slug,enabled) VALUES('alpha',1)`),
  d1.prepare(`INSERT INTO glassbox_tts_clips(id,tenant_slug,session_id,mime,sequence,created_at,expires_at,state)
    VALUES('clip1','alpha','sess1','audio/wav',1,?,?,'ready')`).bind(now(), now() + 600),
]);
const ttsEnv = {DB: d1, AUDIO_BUCKET: bucket};
const own = await getTtsClip(ttsEnv, 'alpha', 'sess1', 'clip1');
assert.equal(own?.mime, 'audio/wav');
assert.equal(await getTtsClip(ttsEnv, 'beta', 'sess1', 'clip1'), null, 'cross-tenant clip denied');
assert.equal(await getTtsClip(ttsEnv, 'alpha', 'sess2', 'clip1'), null, 'wrong session denied');

// Disabling the tenant policy blocks retrieval and lets the expiry pass delete it.
await d1.prepare(`UPDATE glassbox_tts_policy SET enabled=0 WHERE tenant_slug='alpha'`).bind().run();
assert.equal(await getTtsClip(ttsEnv, 'alpha', 'sess1', 'clip1'), null, 'policy off denies');
await expireTtsClips(ttsEnv);
assert.ok(!objects.has('glassbox-tts/alpha/sess1/clip1'), 'disabled clip removed');

console.log('storage isolation (KV cache + R2 TTS archive): ok');
