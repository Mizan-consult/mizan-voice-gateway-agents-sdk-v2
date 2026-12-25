// Read-only WhatsApp go-live check: it must report blockers honestly and
// must not turn the 10-minute target into a promise.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleModule } from './security-helpers.mjs';

const { whatsappReadiness } = await bundleModule('src/lib/customer-messaging/whatsapp-readiness.ts');

const readyInput = {
  platformEnabled: true,
  webhookOrigin: 'https://mizanconsult.com',
  verifyTokenConfigured: true,
  subscriptionAllowed: true,
  channel: { state: 'connected', hasCredential: true, tested: true, label: '+20 100 000 0000' },
};

test('ready only when every step is done', () => {
  const result = whatsappReadiness(readyInput);
  assert.equal(result.ready, true);
  assert.equal(result.state, 'ready');
  assert.equal(result.targetMinutes, 10);
  assert.equal(result.steps.length, 6);
});

test('missing platform settings block the promise', () => {
  const result = whatsappReadiness({
    ...readyInput,
    platformEnabled: false,
    webhookOrigin: null,
    verifyTokenConfigured: false,
    subscriptionAllowed: false,
  });
  assert.equal(result.ready, false);
  assert.equal(result.state, 'blocked');
  assert.deepEqual(
    result.steps.filter(step => step.status === 'blocked').map(step => step.id),
    ['platform', 'webhook', 'verify', 'subscription'],
  );
  assert.match(result.etaNote, /مش مضمونة/u);
});

test('connected but untested stays incomplete', () => {
  const result = whatsappReadiness({
    ...readyInput,
    channel: { state: 'connected', hasCredential: true, tested: false },
  });
  assert.equal(result.ready, false);
  assert.equal(result.state, 'incomplete');
  assert.equal(result.steps.find(step => step.id === 'test_reply').status, 'todo');
});

test('attention channel is blocked, not silently disconnected', () => {
  const result = whatsappReadiness({
    ...readyInput,
    channel: { state: 'attention', hasCredential: false, tested: false },
  });
  assert.equal(result.ready, false);
  assert.equal(result.state, 'blocked');
  assert.equal(result.steps.find(step => step.id === 'channel').status, 'blocked');
});
