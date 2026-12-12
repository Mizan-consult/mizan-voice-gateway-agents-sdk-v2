// Regression: Deepgram reconnection is bounded and observable. Three failed
// reconnects must surface "unavailable" exactly once instead of leaving the
// call silently unable to hear the caller, and a successful reconnect resets
// the retry budget. close() cancels any pending reconnect.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bundleModule} from './reliability-helpers.mjs';

const {DeepgramStreamingSession} = await bundleModule('src/lib/deepgram-stt.ts');

class FakeSocket {
  constructor() { this.readyState = 1; this.sent = []; this.listeners = {}; }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; this.emit('close', {}); }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
  emit(type, event) { for (const listener of this.listeners[type] ?? []) listener(event); }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, timeout = 4000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('condition not reached');
    await sleep(20);
  }
};

test('a transient connect failure reconnects and reports connected again', async () => {
  const statuses = [];
  let calls = 0;
  const socket = new FakeSocket();
  const session = new DeepgramStreamingSession('key', {onFinalTranscript() {}, onStatus: status => statuses.push(status)}, {
    webSocketFactory: async () => {
      if (++calls === 1) throw new Error('network down');
      return socket;
    },
  });
  await session.connect();
  await waitFor(() => statuses.includes('connected'));
  assert.deepEqual(statuses.slice(0, 1), ['reconnecting']);
  assert.equal(calls, 2);
  assert.equal(session.getState(), 'connected');
  session.close();
  assert.equal(session.getState(), 'closed');
});

test('exhausted reconnects report unavailable once and stop retrying', async () => {
  const statuses = [];
  const errors = [];
  let calls = 0;
  const session = new DeepgramStreamingSession('key', {
    onFinalTranscript() {},
    onStatus: status => statuses.push(status),
    onError: error => errors.push(error.message),
  }, {webSocketFactory: async () => { calls++; throw new Error('down'); }});
  await session.connect();
  await waitFor(() => statuses.includes('unavailable'), 6000);
  assert.equal(calls, 4); // initial attempt + three bounded reconnects
  assert.equal(statuses.filter(status => status === 'unavailable').length, 1);
  // A late audio frame must not restart or re-report anything.
  session.sendAudio(new Uint8Array([1, 0, 2, 0, 3, 0]).buffer);
  await sleep(50);
  assert.equal(calls, 4);
  assert.equal(errors.filter(message => message === 'Deepgram unavailable after reconnect attempts').length, 1);
  assert.equal(session.getState(), 'unavailable');
  session.close();
});

test('close() cancels a pending reconnect', async () => {
  let calls = 0;
  const session = new DeepgramStreamingSession('key', {onFinalTranscript() {}}, {
    webSocketFactory: async () => { calls++; throw new Error('down'); },
  });
  await session.connect();
  await waitFor(() => calls === 1);
  session.close();
  await sleep(400); // longer than the first backoff
  assert.equal(calls, 1);
  assert.equal(session.getState(), 'closed');
});
