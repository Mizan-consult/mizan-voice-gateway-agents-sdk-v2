// One canonical legal document per subject, hosted on AI Hub. Local paths only redirect.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CENTRAL_LEGAL, centralLegalTarget } from '../src/lib/central-legal.ts';

test('legacy local paths map to the central AI Hub documents', () => {
  for (const path of ['/privacy', '/privacy.html']) assert.equal(centralLegalTarget(path), CENTRAL_LEGAL.privacy);
  for (const path of ['/terms', '/terms.html']) assert.equal(centralLegalTarget(path), CENTRAL_LEGAL.terms);
  assert.equal(centralLegalTarget('/about'), null);
  assert.equal(centralLegalTarget('/'), null);
  assert.equal(centralLegalTarget('/c/mizan-hq'), null);
});

test('the central URLs are stable absolute HTTPS documents', () => {
  assert.equal(CENTRAL_LEGAL.privacy, 'https://ai.mizanconsult.com/privacy');
  assert.equal(CENTRAL_LEGAL.terms, 'https://ai.mizanconsult.com/terms');
});

test('customer-facing pages link to the central documents instead of local copies', () => {
  for (const page of ['index.html', 'about.html', 'signup.html', 'client.html']) {
    const html = readFileSync(new URL('../public/' + page, import.meta.url), 'utf8');
    assert.doesNotMatch(html, /href="\/(?:privacy|terms)(?:\.html)?"/u, page);
  }
  assert.match(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'),
    /href="https:\/\/ai\.mizanconsult\.com\/privacy"/u);
  assert.match(readFileSync(new URL('../public/signup.html', import.meta.url), 'utf8'),
    /href="https:\/\/ai\.mizanconsult\.com\/terms"/u);
});
