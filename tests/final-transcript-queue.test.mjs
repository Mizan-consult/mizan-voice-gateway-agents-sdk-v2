// Regression: final caller speech that arrives while the model is answering
// must be buffered in order instead of discarded, and must never grow or
// duplicate unboundedly.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bundleModule} from './reliability-helpers.mjs';

const {FinalTranscriptQueue} = await bundleModule('src/lib/final-transcript-queue.ts');

test('finals heard during a turn are replayed in order', () => {
  const queue = new FinalTranscriptQueue();
  assert.equal(queue.push('أول حاجة', 'ar'), true);
  assert.equal(queue.push('تاني حاجة', 'ar'), true);
  assert.equal(queue.push('ثالث حاجة', 'en'), true);
  assert.deepEqual([queue.shift(), queue.shift(), queue.shift()], [
    {text: 'أول حاجة', language: 'ar'},
    {text: 'تاني حاجة', language: 'ar'},
    {text: 'ثالث حاجة', language: 'en'},
  ]);
  assert.equal(queue.size, 0);
});

test('an immediate duplicate final is not queued twice', () => {
  const queue = new FinalTranscriptQueue();
  queue.push('كرر نفس الكلام', 'ar');
  assert.equal(queue.push('كرر نفس الكلام', 'ar'), false);
  assert.equal(queue.size, 1);
});

test('the queue is bounded and keeps the newest speech', () => {
  const queue = new FinalTranscriptQueue(3);
  for (const text of ['one', 'two', 'three', 'four']) queue.push(text, 'en');
  assert.deepEqual(queue.drain().map(item => item.text), ['two', 'three', 'four']);
  assert.equal(queue.size, 0);
});

test('empty transcripts are ignored and clear() drops buffered speech', () => {
  const queue = new FinalTranscriptQueue();
  assert.equal(queue.push('   ', 'ar'), false);
  queue.push('hello', 'en');
  queue.clear();
  assert.equal(queue.size, 0);
  assert.equal(queue.shift(), undefined);
});
