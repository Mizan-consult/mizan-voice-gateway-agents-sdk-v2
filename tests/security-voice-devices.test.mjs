// Focused regression: cellular-gateway control requests are authenticated
// before their payload is trusted, and the body is bounded and typed before
// it is read into memory.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const {deviceApi} = await bundleModule('src/lib/voice-devices.ts');
const {d1} = memoryDb();
const TENANT = 'alpha', DEVICE = 'dv_' + crypto.randomUUID(), SECRET = 'mzd_' + 'ab'.repeat(32);
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async value => hex(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? new TextEncoder().encode(value) : value));
const b64u = bytes => Buffer.from(bytes).toString('base64url');

d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES(?,'Alpha','active')`).bind(TENANT).run();
d1.prepare(`INSERT INTO voice_devices(id,tenant_slug,label,secret_hash,status,created_at)
  VALUES(?,?,'Phone',?,'active',unixepoch())`).bind(DEVICE, TENANT, await sha256(SECRET)).run();

async function signed(body, {secret = SECRET, path = '/api/voice/device/heartbeat'} = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = 'nonce' + crypto.randomUUID().replace(/-/g, '');
  const message = `mizan-device-v1\nPOST\n${path}\n${timestamp}\n${nonce}\n${await sha256(body)}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const signature = b64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))));
  return new Request('https://voice.example.test' + path, {method: 'POST', body, headers: {
    'Content-Type': 'application/json', 'X-Mizan-Device-Id': DEVICE, 'X-Mizan-Timestamp': String(timestamp),
    'X-Mizan-Nonce': nonce, 'X-Mizan-Signature': signature, Authorization: 'Bearer ' + secret,
  }});
}
const env = {DB: d1, SESSION_SECRET: 'test-session-secret-at-least-32-chars!!', VOICE_DEVICE_TENANTS: TENANT};
const body = JSON.stringify({appVersion: '1.0.0', androidSdk: 34, audioReady: true});

// Unauthenticated payloads are rejected without touching the device registry.
const anonymous = new Request('https://voice.example.test/api/voice/device/heartbeat', {method: 'POST', body, headers: {'Content-Type': 'application/json'}});
assert.equal((await deviceApi(anonymous, env, new URL('https://voice.example.test/api/voice/device/heartbeat'))).status, 401);

// Oversized and non-JSON bodies are refused.
const oversized = new Request('https://voice.example.test/api/voice/device/heartbeat', {method: 'POST', body: 'x'.repeat(20 * 1024), headers: {'Content-Type': 'application/json'}});
assert.equal((await deviceApi(oversized, env, new URL('https://voice.example.test/api/voice/device/heartbeat'))).status, 413);
const wrongType = new Request('https://voice.example.test/api/voice/device/heartbeat', {method: 'POST', body, headers: {'Content-Type': 'text/plain'}});
assert.equal((await deviceApi(wrongType, env, new URL('https://voice.example.test/api/voice/device/heartbeat'))).status, 415);

// A correctly signed request is accepted...
const ok = await deviceApi(await signed(body), env, new URL('https://voice.example.test/api/voice/device/heartbeat'));
assert.equal(ok.status, 200);
assert.equal((await ok.json()).ok, true);

// ...and its nonce cannot be replayed.
const replayRequest = await signed(body);
const replayCopy = replayRequest.clone();
assert.equal((await deviceApi(replayRequest, env, new URL('https://voice.example.test/api/voice/device/heartbeat'))).status, 200);
assert.equal((await deviceApi(replayCopy, env, new URL('https://voice.example.test/api/voice/device/heartbeat'))).status, 409);

// A wrong device secret never authenticates.
assert.equal((await deviceApi(await signed(body, {secret: 'mzd_' + 'cd'.repeat(32)}), env,
  new URL('https://voice.example.test/api/voice/device/heartbeat'))).status, 401);

console.log('voice device upload protection: ok');
