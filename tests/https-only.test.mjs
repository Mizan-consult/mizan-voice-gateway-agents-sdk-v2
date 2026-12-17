// Plain http is refused before anything handles the request: pages redirect
// to https, but API calls, form posts and WebSocket upgrades are rejected.
// Run: node --import ./tests/ts-register.mjs --test tests/https-only.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { isInsecureRequest, httpsOnlyResponse } from '../src/lib/https-only.ts';

const req = (url, method = 'GET', headers = {}) => new Request(url, { method, headers });
const run = (url, method = 'GET', headers = {}) => {
  const request = req(url, method, headers);
  return httpsOnlyResponse(request, new URL(url), { 'X-Test': '1' });
};

test('https requests pass through untouched', () => {
  assert.equal(run('https://mizanconsult.com/widget/mizan-hq.js'), null);
  assert.equal(run('https://mizanconsult.com/api/voice/token', 'POST'), null);
});

test('loopback is exempt for local development', () => {
  for (const host of ['http://localhost:8787/', 'http://127.0.0.1:8787/docs', 'http://[::1]:8787/']) {
    assert.equal(isInsecureRequest(new URL(host)), false, host);
    assert.equal(run(host), null, host);
  }
});

test('http pages are redirected to the same url over https', () => {
  const response = run('http://mizanconsult.com/marketplace?lang=ar');
  assert.equal(response.status, 301);
  assert.equal(response.headers.get('location'), 'https://mizanconsult.com/marketplace?lang=ar');
});

test('http api calls are refused, never redirected', () => {
  for (const [url, method] of [['http://mizanconsult.com/api/voice/token', 'POST'], ['http://mizanconsult.com/api/client/auth/login', 'POST']]) {
    const response = run(url, method);
    assert.equal(response.status, 403, url);
    assert.equal(response.headers.get('location'), null);
  }
});

test('http form posts and websocket upgrades are refused', () => {
  assert.equal(run('http://mizanconsult.com/webhooks/xpay', 'POST').status, 403);
  assert.equal(run('http://mizanconsult.com/ws', 'GET', { Upgrade: 'websocket' }).status, 403);
});
