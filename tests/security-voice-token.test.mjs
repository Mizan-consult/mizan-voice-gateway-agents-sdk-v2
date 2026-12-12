// Focused regression: public voice admission stays bounded per caller and per
// tenant, and a suspended tenant cannot be admitted at all.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const {reserveVoiceCall} = await bundleModule('src/lib/voice-access.ts');
const {d1, db} = memoryDb();
const SECRET = 'test-session-secret-at-least-32-chars!!';
const IP = 'ip-hash-a', OTHER = 'ip-hash-b';
db.exec(`INSERT INTO tenants(slug,name,status,max_concurrent_sessions) VALUES('alpha','Alpha','active',2),('paused','Paused','suspended',2)`);

const reserve = (ip = IP, max = 2, daily = 20) =>
  reserveVoiceCall(d1, 'alpha', ip, max, 'https://voice.example.test', SECRET, 10, undefined, false, daily);

// A legitimate caller gets a signed, single-use ticket.
const ticket = await reserve();
assert.match(ticket.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
assert.match(ticket.endToken, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);

// Concurrent capacity is enforced: with one slot, the next caller waits.
assert.equal(await reserve(OTHER, 1), null);

// Hourly per-IP budget: fill this IP's hour window.
const now = Math.floor(Date.now() / 1000);
db.exec('DELETE FROM voice_admissions');
for (let i = 0; i < 10; i++) {
  await d1.prepare(`INSERT INTO voice_admissions(session_id,tenant_slug,ip_key,created_at,expires_at,state)
    VALUES(?, 'alpha', ?, ?, ?, 'closed')`).bind('old' + i, IP, now - 10, now - 10).run();
}
assert.equal(await reserve(), null);
assert.ok(await reserve(OTHER), 'another caller is not punished for the first one');

// Daily per-IP budget: rows inside 24h but outside the hour window.
db.exec('DELETE FROM voice_admissions');
for (let i = 0; i < 20; i++) {
  await d1.prepare(`INSERT INTO voice_admissions(session_id,tenant_slug,ip_key,created_at,expires_at,state)
    VALUES(?, 'alpha', ?, ?, ?, 'closed')`).bind('day' + i, IP, now - 7200, now - 7200).run();
}
assert.equal(await reserve(), null);

// Device admissions keep their own hourly bound and opt out of the public daily cap.
db.exec('DELETE FROM voice_admissions');
for (let i = 0; i < 20; i++) {
  await d1.prepare(`INSERT INTO voice_admissions(session_id,tenant_slug,ip_key,created_at,expires_at,state)
    VALUES(?, 'alpha', ?, ?, ?, 'closed')`).bind('dev' + i, IP, now - 7200, now - 7200).run();
}
assert.ok(await reserveVoiceCall(d1, 'alpha', IP, 2, 'https://voice.example.test', SECRET, 120, undefined, false, null));

// A suspended tenant is never admitted, even with a fresh budget.
db.exec('DELETE FROM voice_admissions');
db.exec("UPDATE tenants SET status='suspended' WHERE slug='alpha'");
assert.equal(await reserve(), null);
db.exec("UPDATE tenants SET status='active' WHERE slug='alpha'");

// Budget recovers once the old admissions age out.
db.exec('DELETE FROM voice_admissions');
assert.ok(await reserve());
console.log('voice token admission: ok');
