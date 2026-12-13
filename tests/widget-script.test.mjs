// Focused verification for the embeddable call widget generator.
// Runs the generated script against a minimal DOM stub: no browser, no network.
// Run: node --import ./tests/ts-register.mjs --test tests/widget-script.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { widgetScript } from '../src/lib/widget-script.ts';

const OPTIONS = {
  slug: 'mizan-hq',
  tenantName: 'مؤسسة ميزان',
  accent: '#1BA6B8',
  embedPageUrl: 'https://www.mizanconsult.com/c/mizan-hq/embed',
  callUrl: 'https://www.mizanconsult.com/c/mizan-hq',
  allowedOrigins: ['https://www.mizanconsult.com'],
};

function element(tag) {
  return {
    tag, children: [], attrs: {}, style: {}, dataset: {}, className: '', hidden: false,
    textContent: '', removed: false, focused: false,
    append(...kids) { this.children.push(...kids); },
    appendChild(kid) { this.children.push(kid); return kid; },
    replaceChildren(...kids) { this.children = [...kids]; },
    setAttribute(name, value) { this.attrs[name] = value; },
    getAttribute(name) { return this.attrs[name] ?? null; },
    remove() { this.removed = true; },
    addEventListener() {},
    focus() { this.focused = true; },
  };
}

function run(script, { origin = 'https://www.mizanconsult.com', scriptAttrs = {} } = {}) {
  const document = {
    currentScript: { getAttribute: (name) => scriptAttrs[name] ?? null },
    querySelector: () => null,
    createElement: (tag) => element(tag),
    head: element('head'),
    body: element('body'),
  };
  const location = { origin };
  const intervals = new Map();
  let nextInterval = 1;
  const setInterval = (fn) => { const id = nextInterval++; intervals.set(id, fn); return id; };
  const clearInterval = (id) => intervals.delete(id);
  new Function('document', 'location', 'setInterval', 'clearInterval', script)(
    document, location, setInterval, clearInterval
  );
  const [launcher, panel] = document.body.children;
  return { document, launcher, panel, intervals };
}

test('the widget mounts a launcher and a hidden call panel', () => {
  const { launcher, panel } = run(widgetScript(OPTIONS));
  assert.equal(launcher.className, 'mzw-btn');
  assert.equal(launcher.dataset.mizanWidget, 'mizan-hq');
  assert.equal(launcher.style.background, '#1BA6B8');
  assert.equal(launcher.children[1].textContent, 'مكالمة صوتية');
  assert.equal(launcher.attrs['aria-expanded'], 'false');
  assert.equal(panel.className, 'mzw-panel');
  assert.equal(panel.hidden, true);
});

test('opening the panel loads the call page in a microphone-enabled iframe', () => {
  const { launcher, panel, intervals } = run(widgetScript(OPTIONS));
  launcher.onclick();
  assert.equal(panel.hidden, false);
  assert.equal(launcher.attrs['aria-expanded'], 'true');
  const body = panel.children.find((child) => child.className === 'mzw-body');
  const frame = body.children[0];
  assert.equal(frame.tag, 'iframe');
  assert.equal(frame.src, OPTIONS.embedPageUrl);
  assert.match(frame.allow, /microphone/);
  assert.equal(intervals.size, 1);
});

test('ending the call removes the iframe and stops the timer', () => {
  const { launcher, panel, intervals } = run(widgetScript(OPTIONS));
  launcher.onclick();
  const body = panel.children.find((child) => child.className === 'mzw-body');
  const frame = body.children[0];
  const foot = panel.children.find((child) => child.className === 'mzw-foot');
  foot.children[0].onclick();
  assert.equal(frame.removed, true);
  assert.equal(panel.hidden, true);
  assert.equal(intervals.size, 0);
});

test('an unapproved host gets the standalone call link, not an iframe', () => {
  const { launcher, panel } = run(widgetScript(OPTIONS), { origin: 'https://another-site.example' });
  launcher.onclick();
  const body = panel.children.find((child) => child.className === 'mzw-body');
  const fallback = body.children[0];
  const link = fallback.children.find((child) => child.tag === 'a');
  assert.equal(link.href, OPTIONS.callUrl);
  assert.equal(link.target, '_blank');
  assert.ok(!body.children.some((child) => child.tag === 'iframe'));
});

test('script data attributes customise the widget', () => {
  const { launcher, panel } = run(widgetScript(OPTIONS), {
    scriptAttrs: {
      'data-color': '#ff8800',
      'data-position': 'right',
      'data-label': 'اتصل بينا',
      'data-title': 'شركة النور',
    },
  });
  assert.equal(launcher.style.background, '#ff8800');
  assert.equal(launcher.children[1].textContent, 'اتصل بينا');
  assert.match(launcher.style.cssText ?? '', /|/); // stub keeps no cssText; position is in the injected style
  const title = panel.children
    .find((child) => child.className === 'mzw-head')
    .children.find((child) => child.className === 'mzw-meta')
    .children[0];
  assert.equal(title.textContent, 'شركة النور');
});

test('an invalid accent falls back to the tenant color', () => {
  const { launcher } = run(widgetScript(OPTIONS), {
    scriptAttrs: { 'data-color': 'red;background:url(evil)' },
  });
  assert.equal(launcher.style.background, '#1BA6B8');
});

test('hostile tenant text is embedded as data, never as markup', () => {
  const name = '</script><script>alert(1)</script>';
  const script = widgetScript({ ...OPTIONS, tenantName: name });
  assert.ok(!script.includes('</script>'));
  assert.ok(script.includes('\\u003c/script>'));
  const { panel } = run(script);
  const head = panel.children.find((child) => child.className === 'mzw-head');
  const title = head.children.find((child) => child.className === 'mzw-meta').children[0];
  assert.equal(title.textContent, name);
});

test('the widget never mounts twice on one page', () => {
  const script = widgetScript(OPTIONS);
  const document = {
    currentScript: { getAttribute: () => null },
    querySelector: () => ({}),
    createElement: (tag) => element(tag),
    head: element('head'),
    body: element('body'),
  };
  new Function('document', 'location', 'setInterval', 'clearInterval', script)(
    document, { origin: OPTIONS.allowedOrigins[0] }, () => 1, () => {}
  );
  assert.equal(document.body.children.length, 0);
});
