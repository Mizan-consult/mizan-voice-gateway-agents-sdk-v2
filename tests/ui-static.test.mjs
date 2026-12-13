// Static UI invariants: mobile table overflow guards, RTL/LTR entry fields and
// announced error regions. These are structural regressions, not browser tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';

const root = new URL('..', import.meta.url).pathname;
const html = file => readFileSync(root + 'public/' + file, 'utf8');
const pages = () => readdirSync(root + 'public').filter(f => f.endsWith('.html'));

test('every workspace table has a horizontal scroll container', () => {
  const source = html('client.html');
  for (const match of source.matchAll(/<table\b/g)) {
    const before = source.slice(Math.max(0, match.index - 160), match.index);
    assert.match(before, /table-scroll|overflow-x:\s*auto|ws-table-wrap/u, 'unwrapped table at ' + match.index);
  }
});

test('the client workspace keeps a narrow-screen table guard in CSS', () => {
  const css = readFileSync(root + 'public/css/workspace.css', 'utf8');
  assert.match(css, /@media \(max-width: 640px\)[\s\S]*?\.card > table[\s\S]*?overflow-x: auto/u);
});

test('password, email and phone inputs declare their entry direction', () => {
  for (const page of pages()) {
    const source = html(page);
    for (const match of source.matchAll(/<input\b[^>]*type="(?:password|email|tel|url)"[^>]*>/g)) {
      assert.match(match[0], /\bdir="/u, `${page}: ${match[0].slice(0, 80)}`);
    }
  }
});

test('login errors are announced to assistive technology', () => {
  assert.match(html('login.html'), /id="error" role="alert"/u);
});
