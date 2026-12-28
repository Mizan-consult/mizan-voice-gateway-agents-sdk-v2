// Focused verification for the browser call page's pure resilience helpers:
// microphone error guidance, truthful connection notices and the uplink
// backpressure decision. Runs the real public/js/call-client.js in a bare VM
// context: no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const root = new URL('..', import.meta.url).pathname;
const sandbox = {};
vm.runInNewContext(readFileSync(root + 'public/js/call-client.js', 'utf8'), sandbox);
const client = sandbox.MizanCallClient;

test('known microphone failures get a specific, actionable message', () => {
  const denied = client.micErrorGuidance({name: 'NotAllowedError'});
  assert.match(denied.message, /اسمح بالميكروفون/u);
  assert.equal(denied.textFallback, true);
  assert.equal(denied.known, true);

  const missing = client.micErrorGuidance({name: 'NotFoundError'});
  assert.match(missing.message, /لا يوجد ميكروفون/u);
  assert.match(missing.message, /الكتابة/u);

  const busy = client.micErrorGuidance({name: 'NotReadableError'});
  assert.match(busy.message, /تطبيق آخر/u);

  const insecure = client.micErrorGuidance({name: 'SecurityError'});
  assert.match(insecure.message, /HTTPS/u);
});

test('an unknown microphone failure still offers the text fallback', () => {
  for (const error of [{name: 'WeirdError'}, null, undefined, 'boom']) {
    const guidance = client.micErrorGuidance(error);
    assert.equal(guidance.textFallback, true);
    assert.equal(guidance.known, false);
    assert.match(guidance.message, /اكتب رسالتك/u);
  }
});

test('connection notices never claim a call succeeded when it did not', () => {
  assert.match(client.connectionNotice('dropped').text, /لم تكتمل/u);
  assert.match(client.connectionNotice('server').text, /لم تبدأ/u);
  assert.match(client.connectionNotice('offline').text, /لا يوجد اتصال/u);
  assert.doesNotMatch(client.connectionNotice('dropped').text, /بنجاح|اكتملت/u);
  assert.equal(client.connectionNotice('online').tone, 'notice');
  assert.equal(client.connectionNotice('slow').tone, 'notice');
  assert.equal(client.connectionNotice('unknown-kind').text, '');
});

test('a dropped call offers a retry, an ordinary status does not', () => {
  assert.equal(client.reconnectAction('dropped').canRetry, true);
  assert.equal(client.reconnectAction('server').canRetry, true);
  assert.equal(client.reconnectAction('offline').canRetry, true);
  assert.equal(client.reconnectAction('online').canRetry, false);
  assert.match(client.reconnectAction('dropped').retryLabel, /مكالمة جديدة/u);
});

test('audio frames are dropped once the uplink buffer is backed up', () => {
  assert.equal(client.shouldSendAudioFrame(0), true);
  assert.equal(client.shouldSendAudioFrame(131072), true, 'at the cap still sends');
  assert.equal(client.shouldSendAudioFrame(131073), false);
  assert.equal(client.shouldSendAudioFrame(4096, 2048), false);
  assert.equal(client.shouldSendAudioFrame(1024, 2048), true);
  assert.equal(client.shouldSendAudioFrame(undefined), true, 'unknown buffer does not stall audio');
});
