// Focused regression: a signed session must reflect current authorization,
// not the claims captured at login. Deleted users, demoted admins and
// suspended tenants are rejected; a revoked revision is rejected too.
import assert from 'node:assert/strict';
import {memoryDb, now} from './security-helpers.mjs';
import {getSessionUser} from '../src/lib/auth.ts';

const SECRET = 'test-session-secret-at-least-32-chars!!';
const b64u = value => Buffer.from(value).toString('base64url');
async function token(claims) {
  const iat = now();
  const json = JSON.stringify({jti: crypto.randomUUID(), iat, exp: iat + 604800, ...claims});
  const payload = b64u(json);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(json)));
  return payload + '.' + Buffer.from(signature).toString('base64url');
}
const request = cookie => new Request('https://portal.example.test/api/client/support', {headers: cookie ? {Cookie: '__Host-mizan_session=' + cookie} : {}});

const {d1} = memoryDb();
d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active'),('beta','Beta','active'),('gamma','Gamma','suspended')`).bind().run();
d1.prepare(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
  ('owner','alpha','owner@example.test','x','super_admin'),
  ('worker','alpha','worker@example.test','x','employee'),
  ('moved','alpha','moved@example.test','x','clinic_admin'),
  ('other','beta','other@example.test','x','clinic_admin'),
  ('suspended','gamma','suspended@example.test','x','clinic_admin')`).bind().run();
d1.prepare(`INSERT INTO account_session_revisions(user_id,revision) VALUES('owner','rev-2')`).bind().run();
const env = {SESSION_SECRET: SECRET, DB: d1};

// A current session keeps working.
assert.equal((await getSessionUser(request(await token({id: 'owner', email: 'owner@example.test', role: 'super_admin', tenantSlug: 'alpha', revision: 'rev-2'})), env))?.id, 'owner');

// A deleted user's session is dead.
assert.equal(await getSessionUser(request(await token({id: 'ghost', email: 'ghost@example.test', role: 'super_admin', tenantSlug: 'alpha'})), env), null);

// A demoted admin cannot keep the stale super_admin claim.
const demoted = await getSessionUser(request(await token({id: 'worker', email: 'worker@example.test', role: 'super_admin', tenantSlug: 'alpha'})), env);
assert.equal(demoted?.role, 'employee');
assert.notEqual(demoted?.role, 'super_admin');

// A suspended tenant invalidates its users' sessions.
assert.equal(await getSessionUser(request(await token({id: 'suspended', email: 'suspended@example.test', role: 'clinic_admin', tenantSlug: 'gamma'})), env), null);

// The current tenant is taken from the database, never from a stale claim.
const moved = await getSessionUser(request(await token({id: 'moved', email: 'moved@example.test', role: 'clinic_admin', tenantSlug: 'beta'})), env);
assert.equal(moved?.tenantSlug, 'alpha');

// Revoked revision (e.g. after a password reset) is rejected when the
// account origin is configured, and an unrevoked one is accepted.
const accountEnv = {...env, MIZAN_ACCOUNT_ORIGIN: 'https://account.example.test'};
assert.equal(await getSessionUser(request(await token({id: 'owner', email: 'owner@example.test', role: 'super_admin', tenantSlug: 'alpha', revision: 'rev-1'})), accountEnv), null);
assert.equal((await getSessionUser(request(await token({id: 'owner', email: 'owner@example.test', role: 'super_admin', tenantSlug: 'alpha', revision: 'rev-2'})), accountEnv))?.id, 'owner');

// Expired and tampered tokens are rejected.
const expired = await (async () => {
  const iat = now() - 700000;
  const json = JSON.stringify({id: 'owner', email: 'owner@example.test', role: 'super_admin', tenantSlug: 'alpha', jti: 'x', iat, exp: now() - 10});
  const payload = b64u(json);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(json)));
  return payload + '.' + Buffer.from(signature).toString('base64url');
})();
assert.equal(await getSessionUser(request(expired), env), null);
const valid = await token({id: 'owner', email: 'owner@example.test', role: 'super_admin', tenantSlug: 'alpha', revision: 'rev-2'});
assert.equal(await getSessionUser(request(valid.slice(0, -2) + 'zz'), env), null);
assert.equal(await getSessionUser(request(null), env), null);

console.log('session authorization: ok');
