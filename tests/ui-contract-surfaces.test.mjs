import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const root = new URL('..', import.meta.url).pathname;
const read = file => readFileSync(root + file, 'utf8');

test('call lobby uses the real tenant share-links JSON contract', () => {
  const html = read('public/call.html');
  const js = read('public/js/call-lobby.js');
  assert.match(html, /id="fetch-link"/u);
  assert.match(html, /id="start-call"/u);
  assert.match(html, /id="mic-start"/u);
  assert.match(js, /\/api\/client\/share-links/u);
  assert.match(js, /data\.call_url/u);
  assert.match(js, /response\.status === 401/u);
  assert.match(js, /navigator\.mediaDevices\?\.getUserMedia/u);
});

test('workspace shell exposes the live workspace contract descriptor', () => {
  const html = read('public/workspace.html');
  const js = read('public/js/workspace-app.js');
  assert.match(html, /id="contract-chip"[^>]*>mizan\.workspace\.v1</u);
  assert.match(js, /\/api\/client\/workspace\/contract/u);
  assert.match(js, /descriptor\.contract/u);
});

test('workspace and conversation surfaces use live JSON and SSE contracts', () => {
  const js = read('public/js/workspace-app.js');
  assert.match(js, /\/api\/client\/workspace\/conversations/u);
  assert.match(js, /\/api\/client\/workspace\/runs\/\$\{encodeURIComponent\(runId\)\}\/events/u);
  assert.match(js, /\/api\/client\/workspace\/runs\/\$\{encodeURIComponent\(runId\)\}\/history/u);
  assert.match(js, /body: \{ body, client_message_id: clientMessageId \}/u);
});

test('landing links point to the public call lobby and workspace', () => {
  const index = read('public/index.html');
  assert.match(index, /\/call\.html/u);
  assert.match(index, /\/workspace/u);
});
