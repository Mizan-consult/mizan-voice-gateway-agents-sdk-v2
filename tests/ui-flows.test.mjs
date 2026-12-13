// Behavioral checks for customer-facing inline flows without a browser:
// the page scripts run in a node:vm context with minimal DOM stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const root = new URL('..', import.meta.url).pathname;
const inlineScript = file => {
  const html = readFileSync(root + 'public/' + file, 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(scripts.length, 'inline script found in ' + file);
  return scripts.join('\n');
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

function loginSandbox(fetchImpl) {
  const button = {disabled: false, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }};
  const elements = {
    email: {value: 'owner@example.com'},
    password: {value: 'secret'},
    error: {textContent: '', style: {}},
  };
  const sandbox = {
    document: {
      getElementById: id => elements[id],
      querySelector: selector => selector.includes('button[type="submit"]') ? button : null,
    },
    fetch: fetchImpl,
    localStorage: {getItem: () => null},
    sessionStorage: {setItem() {}},
    window: {location: {href: ''}},
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(inlineScript('login.html'), sandbox);
  return {sandbox, elements, button};
}

const event = {preventDefault() {}};

test('login ignores a second submission while the first is pending', async () => {
  const first = deferred();
  let calls = 0;
  const {sandbox, button} = loginSandbox(() => { calls++; return first.promise; });
  const pending = sandbox.login(event);
  assert.equal(button.disabled, true);
  assert.equal(await sandbox.login(event), false);
  assert.equal(calls, 1, 'no duplicate login request');
  first.resolve({ok: true, json: async () => ({user: {role: 'clinic_admin'}})});
  await pending;
  assert.equal(sandbox.window.location.href, '/client');
  assert.equal(button.disabled, false);
});

test('login shows the provider error and re-enables the form', async () => {
  const {sandbox, elements, button} = loginSandbox(async () => ({ok: false, status: 401, json: async () => ({error: 'بيانات الدخول غير صحيحة'})}));
  assert.equal(await sandbox.login(event), false);
  assert.equal(elements.error.textContent, 'بيانات الدخول غير صحيحة');
  assert.equal(elements.error.style.display, 'block');
  assert.equal(button.disabled, false);
});

test('login reports a server error for a non-JSON failure response', async () => {
  const {sandbox, elements} = loginSandbox(async () => ({ok: false, status: 502, json: async () => { throw new SyntaxError('bad gateway'); }}));
  await sandbox.login(event);
  assert.equal(elements.error.textContent, 'تعذر إكمال الدخول الآن. حاول مرة أخرى بعد قليل.');
});

test('login reports a connection error when fetch rejects', async () => {
  const {sandbox, elements} = loginSandbox(async () => { throw new TypeError('network'); });
  await sandbox.login(event);
  assert.match(elements.error.textContent, /تعذر الاتصال|خطأ في الاتصال/u);
});

function searchSandbox(fetchImpl, query = 'hello') {
  const renders = [];
  const button = {disabled: false};
  const elements = {
    'standalone-search-input': {value: query},
    'standalone-search-scope': {value: 'all'},
    'standalone-search-submit': button,
  };
  const sandbox = {
    document: {getElementById: id => elements[id]},
    MizanSearch: {render: (id, rows, message) => renders.push({id, rows, message})},
    fetch: fetchImpl,
    URLSearchParams,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(inlineScript('search.html'), sandbox);
  return {sandbox, renders, button, elements};
}

test('a short search query does not call the API', async () => {
  let calls = 0;
  const {sandbox, renders} = searchSandbox(async () => { calls++; }, 'a');
  await sandbox.runStandaloneSearch();
  assert.equal(calls, 0);
  assert.match(renders.at(-1).message, /حرفين/u);
});

test('a stale search response cannot overwrite newer results', async () => {
  const requests = [];
  const {sandbox, renders, button, elements} = searchSandbox(() => {
    const d = deferred();
    requests.push(d);
    return d.promise;
  });
  const first = sandbox.runStandaloneSearch();
  assert.equal(button.disabled, true);
  elements['standalone-search-input'].value = 'newer query';
  const second = sandbox.runStandaloneSearch();
  assert.equal(requests.length, 2);

  requests[1].resolve({ok: true, json: async () => ({results: ['new']})});
  await second;
  requests[0].resolve({ok: true, json: async () => ({results: ['old']})});
  await first;

  const withRows = renders.filter(r => r.rows && r.rows.length);
  assert.deepEqual(withRows.at(-1).rows, ['new']);
  assert.equal(button.disabled, false);
});

test('a failed search re-enables the button and keeps an actionable message', async () => {
  const {sandbox, renders, button} = searchSandbox(async () => ({ok: false, status: 401}));
  await sandbox.runStandaloneSearch();
  assert.match(renders.at(-1).message, /تسجيل الدخول/u);
  assert.equal(button.disabled, false);
});
