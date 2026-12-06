import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash, createHmac, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {importTs} from './helpers/runtime.mjs';

const devices = await importTs('src/lib/voice-devices.ts');
const access = await importTs('src/lib/voice-access.ts');
const {default: worker} = await importTs('src/index.ts');
const {createSessionResponse} = await importTs('src/lib/auth.ts');

const sqlite = new DatabaseSync(':memory:');
sqlite.exec('PRAGMA foreign_keys=ON');
sqlite.exec(fs.readFileSync('schema.sql', 'utf8'));
for (let i = 1; i <= 15; i++) sqlite.exec(fs.readFileSync(`migration-${String(i).padStart(3, '0')}.sql`, 'utf8'));
for (const slug of ['mizan-hq', 'other-tenant']) {
  sqlite.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').run(slug, slug, slug);
}

function statement(sql, params = []) {
  return {
    bind(...p) { return statement(sql, p); },
    async first() { return sqlite.prepare(sql).get(...params) || null; },
    async all() { return {results: sqlite.prepare(sql).all(...params)}; },
    async run() {
      const prepared = sqlite.prepare(sql);
      if (prepared.columns().length) return {results: prepared.all(...params), meta: {changes: 0}};
      return {results: [], meta: {changes: Number(prepared.run(...params).changes)}};
    },
  };
}
const db = {
  prepare: statement,
  async batch(statements) {
    sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const s of statements) results.push(await s.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  },
};
const env = {
  DB: db,
  SESSION_SECRET: 'voice-device-test-session-secret-over-32-characters',
  TENANT_CONFIG: {get: async () => null},
};
const origin = 'https://mizanconsult.com';
const b64u = b => Buffer.from(b).toString('base64url');
const sha = s => createHash('sha256').update(s).digest('hex');

function signedRequest(path, body, {id, secret, ts = Math.floor(Date.now() / 1000), nonce = b64u(crypto.getRandomValues(new Uint8Array(16)))} = {}) {
  const text = JSON.stringify(body ?? {});
  const message = `mizan-device-v1\nPOST\n${path}\n${ts}\n${nonce}\n${sha(text)}`;
  const signature = b64u(createHmac('sha256', secret).update(message).digest());
  return new Request(origin + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Mizan-Device-Id': id,
      'X-Mizan-Timestamp': String(ts),
      'X-Mizan-Nonce': nonce,
      'X-Mizan-Signature': signature,
      Authorization: `Bearer ${secret}`,
    },
    body: text,
  });
}

let groups = 0;
async function test(name, fn) {
  try { await fn(); groups++; console.log('PASS ' + name); }
  catch (error) { console.error('FAIL ' + name); throw error; }
}

const hq = await devices.enrollDevice(db, 'mizan-hq', 'HONOR X6c', ['mizan-hq']);
assert.ok(hq.device);
assert.match(hq.secret, /^mzd_[0-9a-f]{64}$/u);

await test('enrollment is limited to the configured tenant allowlist', async () => {
  const denied = await devices.enrollDevice(db, 'other-tenant', 'not allowed', ['mizan-hq']);
  assert.equal(denied.status, 403);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM voice_devices WHERE tenant_slug=?').get('other-tenant').n, 0);
});

await test('the plaintext secret is never stored and the public status omits it', async () => {
  const row = sqlite.prepare('SELECT secret_hash FROM voice_devices WHERE id=?').get(hq.device.id);
  assert.notEqual(row.secret_hash, hq.secret);
  assert.equal(row.secret_hash, await devices.hashDeviceSecret(hq.secret));
  const status = await devices.gatewayStatus(db, 'mizan-hq');
  assert.equal(JSON.stringify(status).includes(hq.secret), false);
  assert.equal(JSON.stringify(status).includes(row.secret_hash), false);
  assert.equal(status.capabilities.liveTransfer, false);
});

await test('a signed heartbeat is accepted, updates status and returns server time', async () => {
  const request = signedRequest('/api/voice/device/heartbeat', {
    appVersion: '0.5.0', androidSdk: 35, shizuku: 'CONNECTED', audioReady: true,
    networkQuality: 'good', batteryOptimized: false, activeCall: false,
    capabilities: {liveTransfer: false, callbackRequest: true},
  }, {id: hq.device.id, secret: hq.secret});
  const response = await worker.fetch(request, env, {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.tenantSlug, 'mizan-hq');
  assert.equal(body.capabilities.liveTransfer, false);
  const status = await devices.gatewayStatus(db, 'mizan-hq');
  assert.equal(status.devices[0].online, true);
  assert.equal(status.devices[0].appVersion, '0.5.0');
  assert.equal(status.devices[0].audioReady, true);
});

await test('the exact same signed request cannot be replayed', async () => {
  const request = signedRequest('/api/voice/device/heartbeat', {activeCall: false}, {id: hq.device.id, secret: hq.secret});
  const first = await worker.fetch(request.clone(), env, {});
  assert.equal(first.status, 200);
  const second = await worker.fetch(request, env, {});
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error, 'Replayed device request');
});

await test('stale clocks, wrong secrets and unsigned requests are rejected', async () => {
  const stale = signedRequest('/api/voice/device/heartbeat', {}, {id: hq.device.id, secret: hq.secret,
    ts: Math.floor(Date.now() / 1000) - 600});
  assert.equal((await worker.fetch(stale, env, {})).status, 401);
  const wrong = signedRequest('/api/voice/device/heartbeat', {}, {id: hq.device.id, secret: 'x'.repeat(40)});
  assert.equal((await worker.fetch(wrong, env, {})).status, 401);
  const unsigned = new Request(origin + '/api/voice/device/heartbeat', {method: 'POST', body: '{}'});
  assert.equal((await worker.fetch(unsigned, env, {})).status, 401);
});

let call;
await test('call reservation derives the tenant server-side and returns a single-use ticket', async () => {
  const request = signedRequest('/api/voice/device/call', {tenantSlug: 'other-tenant'}, {id: hq.device.id, secret: hq.secret});
  const response = await worker.fetch(request, env, {});
  assert.equal(response.status, 200);
  call = await response.json();
  assert.equal(call.tenantSlug, 'mizan-hq');
  assert.match(call.wsPath, /^\/agents\/mizan-voice-agent\/mizan-hq\?/);
  assert.equal(await access.verifyCallTicket(call.token, env.SESSION_SECRET, 'mizan-hq', call.sessionId, origin), true);
  const ticket = await access.readCallTicket(call.token, env.SESSION_SECRET, 'mizan-hq', call.sessionId, origin);
  assert.equal(ticket.device.id, hq.device.id);
  assert.equal(await access.claimVoiceCall(db, 'mizan-hq', call.sessionId), false);
  assert.equal(await access.claimVoiceCall(db, 'mizan-hq', call.sessionId, ticket.device), true);
  const device = sqlite.prepare('SELECT active_session_id FROM voice_devices WHERE id=?').get(hq.device.id);
  assert.equal(device.active_session_id, call.sessionId);
});

await test('a second concurrent call on the same device is refused', async () => {
  const request = signedRequest('/api/voice/device/call', {}, {id: hq.device.id, secret: hq.secret});
  assert.equal((await worker.fetch(request, env, {})).status, 429);
});

await test('caller identity rejects a device bound to another tenant', async () => {
  const body = '{}';
  const raw = new TextEncoder().encode(body);
  const req = signedRequest('/api/voice/device/heartbeat', {}, {id: hq.device.id, secret: hq.secret});
  const mismatch = await devices.verifyCallerIdentity(req, db, raw, 'other-tenant');
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.error, 'Device tenant mismatch');
});

await test('concurrent call reservations are serialized and only one wins', async () => {
  const active = sqlite.prepare('SELECT active_session_id FROM voice_devices WHERE id=?').get(hq.device.id).active_session_id;
  if (active) {
    const end = await worker.fetch(signedRequest('/api/voice/device/end', {sessionId: active},
      {id: hq.device.id, secret: hq.secret}), env, {});
    assert.equal(end.status, 200);
    assert.equal(sqlite.prepare('SELECT state FROM voice_admissions WHERE session_id=?').get(active).state, 'connected');
    await access.releaseVoiceCall(db, 'mizan-hq', active); // agent WebSocket close
  }
  const req1 = signedRequest('/api/voice/device/call', {}, {id: hq.device.id, secret: hq.secret});
  const req2 = signedRequest('/api/voice/device/call', {}, {id: hq.device.id, secret: hq.secret});
  const [r1, r2] = await Promise.all([worker.fetch(req1, env, {}), worker.fetch(req2, env, {})]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 429]);
  const winner = r1.status === 200 ? await r1.json() : await r2.json();
  await worker.fetch(signedRequest('/api/voice/device/end', {sessionId: winner.sessionId},
    {id: hq.device.id, secret: hq.secret}), env, {});
});

await test('a returning caller receives a new session and the old one stays completed', async () => {
  const firstRes = await worker.fetch(signedRequest('/api/voice/device/call', {}, {id: hq.device.id, secret: hq.secret}), env, {});
  assert.equal(firstRes.status, 200);
  const first = await firstRes.json();
  const ticket = await access.readCallTicket(first.token, env.SESSION_SECRET, 'mizan-hq', first.sessionId, origin);
  assert.equal(await access.claimVoiceCall(db, 'mizan-hq', first.sessionId, ticket.device), true);
  sqlite.prepare("INSERT INTO call_sessions(id,tenant_slug,call_status,started_at) VALUES(?,?,'active',unixepoch())")
    .run(first.sessionId, 'mizan-hq');
  await worker.fetch(signedRequest('/api/voice/device/end', {sessionId: first.sessionId},
    {id: hq.device.id, secret: hq.secret}), env, {});
  assert.equal(sqlite.prepare('SELECT call_status FROM call_sessions WHERE id=?').get(first.sessionId).call_status, 'active');
  await access.releaseVoiceCall(db, 'mizan-hq', first.sessionId);
  const secondRes = await worker.fetch(signedRequest('/api/voice/device/call', {}, {id: hq.device.id, secret: hq.secret}), env, {});
  const second = await secondRes.json();
  assert.notEqual(second.sessionId, first.sessionId);
  assert.match(second.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.equal(sqlite.prepare('SELECT call_status FROM call_sessions WHERE id=?').get(first.sessionId).call_status, 'completed');
  await worker.fetch(signedRequest('/api/voice/device/end', {sessionId: second.sessionId},
    {id: hq.device.id, secret: hq.secret}), env, {});
});

await test('reserved session end is owner-scoped and idempotent', async () => {
  const response = await worker.fetch(signedRequest('/api/voice/device/call', {}, {id: hq.device.id, secret: hq.secret}), env, {});
  assert.equal(response.status, 200);
  const reserved = await response.json();
  const second = await devices.enrollDevice(db, 'mizan-hq', 'another phone', ['mizan-hq']);
  const denied = await worker.fetch(signedRequest('/api/voice/device/end', {sessionId: reserved.sessionId},
    {id: second.device.id, secret: second.secret}), env, {});
  assert.equal(denied.status, 404);
  const forgedEvent = await worker.fetch(signedRequest('/api/voice/device/event', {eventId:'evt-forged-owner',type:'call_outcome',sessionId:reserved.sessionId},
    {id: second.device.id, secret: second.secret}), env, {});
  assert.equal(forgedEvent.status, 400);
  for (let i=0;i<2;i++) {
    const ended = await worker.fetch(signedRequest('/api/voice/device/end', {sessionId: reserved.sessionId},
      {id: hq.device.id, secret: hq.secret}), env, {});
    assert.equal(ended.status, 200);
  }
  assert.equal(sqlite.prepare('SELECT state FROM voice_admissions WHERE session_id=?').get(reserved.sessionId).state, 'closed');
  assert.equal(sqlite.prepare('SELECT active_session_id FROM voice_devices WHERE id=?').get(hq.device.id).active_session_id, null);
});

await test('Android gateway event types and credential rotation are compatible', async () => {
  const response = await worker.fetch(signedRequest('/api/voice/device/call', {}, {id: hq.device.id, secret: hq.secret}), env, {});
  assert.equal(response.status, 200);
  const reserved = await response.json();
  const ticket = await access.readCallTicket(reserved.token, env.SESSION_SECRET, 'mizan-hq', reserved.sessionId, origin);
  const event = await worker.fetch(signedRequest('/api/voice/device/event', {eventId:'evt-pilot-outcome',type:'call_outcome',sessionId:reserved.sessionId},
    {id: hq.device.id, secret: hq.secret}), env, {});
  assert.equal(event.status, 200);
  const rotated = await devices.rotateDeviceSecret(db,'mizan-hq',hq.device.id);
  assert.match(rotated.secret, /^mzd_[0-9a-f]{64}$/u);
  assert.equal(await access.claimVoiceCall(db,'mizan-hq',reserved.sessionId,ticket.device),false);
  hq.secret = rotated.secret;
  await worker.fetch(signedRequest('/api/voice/device/end',{sessionId:reserved.sessionId},{id:hq.device.id,secret:hq.secret}),env,{});
});

await test('duplicate events are deduplicated and personal data is scrubbed from detail', async () => {
  const eventId = 'evt-' + randomUUID();
  const body = {eventId, type: 'call_missed', outcome: 'no_answer', detail: 'caller +201001234567 mail a@b.com'};
  for (let i = 0; i < 2; i++) {
    const response = await worker.fetch(signedRequest('/api/voice/device/event', body, {id: hq.device.id, secret: hq.secret}), env, {});
    assert.equal(response.status, 200);
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM voice_device_events WHERE event_id=?').get(eventId).n, 1);
  const detail = sqlite.prepare('SELECT detail FROM voice_device_events WHERE event_id=?').get(eventId).detail;
  assert.equal(detail.includes('201001234567'), false);
  assert.equal(detail.includes('a@b.com'), false);
  const status = await devices.gatewayStatus(db, 'mizan-hq');
  assert.equal(status.last24h.call_missed, 1);
});

await test('rotation invalidates the old secret and revocation denies every request', async () => {
  const rotated = await devices.rotateDeviceSecret(db, 'mizan-hq', hq.device.id);
  assert.ok(rotated.secret && rotated.secret !== hq.secret);
  const old = signedRequest('/api/voice/device/heartbeat', {}, {id: hq.device.id, secret: hq.secret});
  assert.equal((await worker.fetch(old, env, {})).status, 401);
  const fresh = signedRequest('/api/voice/device/heartbeat', {}, {id: hq.device.id, secret: rotated.secret});
  assert.equal((await worker.fetch(fresh, env, {})).status, 200);
  assert.equal(await devices.revokeDevice(db, 'mizan-hq', hq.device.id), true);
  const revoked = signedRequest('/api/voice/device/heartbeat', {}, {id: hq.device.id, secret: rotated.secret});
  assert.equal((await worker.fetch(revoked, env, {})).status, 403);
});

await test('cleanup expires nonces and stale active-call pointers without touching live calls', async () => {
  const fresh = await devices.enrollDevice(db, 'mizan-hq', 'second', ['mizan-hq']);
  assert.ok(fresh.device);
  sqlite.prepare("INSERT INTO voice_device_nonces(device_id,nonce,expires_at) VALUES(?, 'old', unixepoch()-1)").run(fresh.device.id);
  sqlite.prepare('UPDATE voice_devices SET active_session_id=? WHERE id=?').run(randomUUID(), fresh.device.id);
  await devices.cleanupVoiceDevices(db);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM voice_device_nonces WHERE nonce='old'").get().n, 0);
  assert.equal(sqlite.prepare('SELECT active_session_id FROM voice_devices WHERE id=?').get(fresh.device.id).active_session_id, null);
});

await test('cleanup tolerates pre-device schema but rejects incomplete schema and database failures', async () => {
  const legacy = new DatabaseSync(':memory:');
  const legacyDb = {
    prepare(sql) {
      return {bind() { return this; }, async first() { return legacy.prepare(sql).get(); }};
    },
    async batch() { throw new Error('cleanup must not mutate absent device tables'); },
  };
  try {
    await devices.cleanupVoiceDevices(legacyDb);
    legacy.exec('CREATE TABLE voice_devices (id TEXT PRIMARY KEY)');
    await assert.rejects(devices.cleanupVoiceDevices(legacyDb), /Incomplete voice device schema/);
    legacy.exec('CREATE TABLE voice_device_nonces (nonce TEXT); CREATE TABLE voice_device_events (id TEXT)');
    await assert.rejects(devices.cleanupVoiceDevices(legacyDb), /cleanup must not mutate absent device tables/);
    await assert.rejects(devices.cleanupVoiceDevices({
      prepare() { throw new Error('database unavailable'); },
    }), /database unavailable/);
  } finally {
    legacy.close();
  }
});

const portalEnv = {...env, VOICE_DEVICE_TENANTS: 'mizan-hq,other-tenant'};
const cookies = {};
for (const [id, tenantSlug, role] of [
  ['hq-admin', 'mizan-hq', 'clinic_admin'],
  ['other-admin', 'other-tenant', 'clinic_admin'],
  ['hq-employee', 'mizan-hq', 'employee'],
  ['demoted-admin', 'mizan-hq', 'clinic_admin'],
]) {
  const email = id + '@example.test';
  sqlite.prepare('INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES(?,?,?,?,?)')
    .run(id, tenantSlug, email, 'test-only', id === 'demoted-admin' ? 'employee' : role);
  cookies[id] = (await createSessionResponse({id, tenantSlug, role, email}, portalEnv)).split(';')[0];
}
function portal(suffix, {user = 'hq-admin', data, from = origin, config = portalEnv} = {}) {
  return worker.fetch(new Request(origin + '/api/client/voice-devices' + suffix, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {Cookie: cookies[user] ?? '', Origin: from, 'Content-Type': 'application/json'},
    body: data === undefined ? undefined : JSON.stringify(data),
  }), config, {});
}

await test('full Worker portal enforces enrollment scope and current admin access through rotate and revoke', async () => {
  assert.equal((await portal('', {user:'unknown'})).status, 401);
  assert.equal((await portal('', {user:'hq-employee', data:{label:'Denied'}})).status, 403);
  assert.equal((await portal('', {user:'demoted-admin', data:{label:'Denied'}})).status, 403);
  assert.equal((await portal('', {data:{label:'Denied'}, from:'https://outside.example'})).status, 403);
  assert.equal((await portal('', {user:'other-admin', config:env})).status, 403);
  assert.equal((await portal('', {data:{label:'Denied', tenantSlug:'other-tenant'}})).status, 400);
  const enrollment = await portal('', {data:{label:'Pilot portal device'}});
  assert.equal(enrollment.status, 201);
  assert.equal(enrollment.headers.get('Cache-Control'), 'no-store');
  const {deviceId, secret} = await enrollment.json();
  assert.equal((await portal('/' + deviceId + '/rotate', {user:'other-admin', data:{}})).status, 404);
  assert.equal((await portal('/' + deviceId + '/revoke', {user:'other-admin', data:{}})).status, 404);
  const status = await (await portal('')).json();
  assert.ok(status.devices.some(device => device.id === deviceId));
  assert.ok(!JSON.stringify(status).includes(secret));
  const rotation = await portal('/' + deviceId + '/rotate', {data:{}});
  assert.equal(rotation.status, 200);
  assert.equal(rotation.headers.get('Cache-Control'), 'no-store');
  const {secret:rotated} = await rotation.json();
  assert.notEqual(rotated, secret);
  const heartbeat = credential => signedRequest('/api/voice/device/heartbeat', {}, {id:deviceId, secret:credential});
  assert.equal((await worker.fetch(heartbeat(secret), portalEnv, {})).status, 401);
  assert.equal((await worker.fetch(heartbeat(rotated), portalEnv, {})).status, 200);
  assert.equal((await portal('/' + deviceId + '/revoke', {data:{}})).status, 200);
  assert.equal((await worker.fetch(heartbeat(rotated), portalEnv, {})).status, 403);
});

await test('full Worker reviews an existing callback once with stable refresh and tenant isolation', async () => {
  const enrollment = await (await portal('', {data:{label:'Callback fixture'}})).json();
  const credentials = {id:enrollment.deviceId, secret:enrollment.secret};
  const event = (eventId, type) => worker.fetch(signedRequest('/api/voice/device/event',
    {eventId,type}, credentials), portalEnv, {});
  assert.equal((await event('callback-fixture', 'handoff_requested')).status, 200);
  assert.equal((await event('ordinary-fixture', 'provider_error')).status, 200);
  const first = await (await portal('')).json();
  const request = first.events.find(e => e.eventId === 'callback-fixture');
  assert.match(request.callbackRequestId, access.UUID);
  assert.equal(request.callbackReviewedAt, null);
  const path = '/callbacks/' + request.callbackRequestId + '/review';
  assert.equal((await portal(path, {user:'other-admin', data:{tenantSlug:'mizan-hq'}})).status, 404);
  assert.equal((await portal(path, {user:'unknown', data:{}})).status, 401);
  assert.equal((await portal(path, {user:'hq-employee', data:{}})).status, 403);
  assert.equal((await portal(path, {user:'demoted-admin', data:{}})).status, 403);
  assert.equal((await portal(path, {data:{}, from:'https://outside.example'})).status, 403);
  assert.equal((await portal(path)).status, 405);
  assert.equal((await portal('/callbacks/' + randomUUID() + '/review', {data:{}})).status, 404);
  const otherId = sqlite.prepare("SELECT id FROM voice_device_events WHERE event_id='ordinary-fixture'").get().id;
  assert.equal((await portal('/callbacks/' + otherId + '/review', {data:{}})).status, 404);
  assert.equal((await event('/callback-reviewed/' + request.callbackRequestId, 'handoff_requested')).status, 400);
  assert.equal((await event('fake-marker', 'callback_reviewed')).status, 400);
  const reviewed = await portal(path, {data:{}});
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.headers.get('Cache-Control'), 'no-store');
  const {reviewedAt} = await reviewed.json();
  assert.ok(Number.isSafeInteger(reviewedAt));
  const again = await portal(path, {data:{}});
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), {reviewedAt});
  const refresh = await (await portal('')).json();
  assert.equal(refresh.events.find(e => e.eventId === 'callback-fixture').callbackReviewedAt, reviewedAt);
  assert.equal(refresh.events.some(e => e.type === 'callback_reviewed'), false);
  assert.equal(refresh.last24h.callback_reviewed, undefined);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM voice_device_events WHERE type='callback_reviewed'").get().n, 1);
  assert.equal((await (await portal('', {user:'other-admin'})).json()).events.length, 0);
});

sqlite.close();
console.log(`Voice devices: ${groups} groups passed; no provider calls or remote resources.`);
