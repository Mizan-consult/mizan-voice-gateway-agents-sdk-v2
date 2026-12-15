import test from 'node:test';
import assert from 'node:assert/strict';
import { prefersMarkdown } from '../src/lib/public-markdown.ts';

test('Markdown is served only when the client explicitly prefers it', () => {
  assert.equal(prefersMarkdown(null), false);
  assert.equal(prefersMarkdown(''), false);
  assert.equal(prefersMarkdown('text/html'), false);
  assert.equal(prefersMarkdown('*/*'), false);
  assert.equal(prefersMarkdown('text/html, text/markdown;q=0.5'), false);
  assert.equal(prefersMarkdown('text/markdown'), true);
  assert.equal(prefersMarkdown('text/markdown, text/html;q=0.8'), true);
  assert.equal(prefersMarkdown('TEXT/MARKDOWN; q=1.0, */*;q=0.1'), true);
  assert.equal(prefersMarkdown('text/markdown;q=0, text/html'), false);
  assert.equal(prefersMarkdown('text/markdown;q=bogus'), false);
});
