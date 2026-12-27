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

// --- Workspace application (public/workspace.html, workspace-app.js/css) ---

const workspaceHtml = () => html('workspace.html');
const workspaceJs = () => readFileSync(root + 'public/js/workspace-app.js', 'utf8');
const workspaceCss = () => readFileSync(root + 'public/css/workspace-app.css', 'utf8');
const workspaceDict = () => {
  const source = workspaceJs();
  const start = source.indexOf('const DICT = {');
  const end = source.indexOf('const state = {');
  assert.ok(start > 0 && end > start, 'workspace DICT block found');
  return source.slice(start, end);
};

test('workspace shell exposes accessible navigation landmarks and bilingual aria labels', () => {
  const source = workspaceHtml();
  assert.match(source, /id="menu-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="sidebar"/u);
  assert.match(source, /id="menu-toggle"[^>]*data-i18n-aria="menu"/u);
  assert.match(source, /id="sidebar"[^>]*data-i18n-aria="workspace"/u);
  assert.match(source, /id="app-nav"[^>]*data-i18n-aria="navSections"/u);
  assert.match(source, /id="conversation-rail"[^>]*data-i18n-aria="conversations"/u);
  assert.match(source, /id="lang-toggle"[^>]*data-i18n-aria="langToggle"/u);
  assert.match(source, /id="theme-toggle"[^>]*data-i18n-aria="theme"/u);
  assert.match(source, /<main[^>]*id="main-content"[^>]*tabindex="-1"/u);
  const js = workspaceJs();
  assert.match(js, /function openSidebar\(\)[\s\S]*?setAttribute\("inert"/u, 'mobile sidebar inerts main content');
  assert.match(js, /function closeSidebar[\s\S]*?removeAttribute\("inert"\)/u);
  assert.match(js, /event\.key === "Escape"[\s\S]*?closeSidebar\(true\)/u);
});

test('workspace agent selector uses real catalog availability and stores selection as conversation metadata', () => {
  const js = workspaceJs();
  assert.match(js, /api\("\/api\/client\/workspace\/catalog"\)/u);
  assert.match(js, /agent\.status === "available"/u);
  assert.match(js, /!available \? ` — \$\{t\("status\.unavailable"\)\}/u);
  assert.match(js, /body: \{ title: text\.slice\(0, 60\), agent: state\.selectedAgent \|\| "mizan" \}/u);
  assert.match(js, /error\.status === 409/u);
  assert.match(js, /agent\.runtimeNote/u);
  const dict = workspaceDict();
  assert.match(dict, /"agent\.runtimeNote":\s*\["[^"]*المشترك[^"]*",\s*"[^"]*shared Mizan runtime[^"]*"\]/u);
});

test('workspace send retry reuses the pending client_message_id instead of duplicating', () => {
  const js = workspaceJs();
  assert.match(js, /if \(options\.retry && state\.pendingSend\)/u);
  assert.match(js, /clientMessageId = state\.pendingSend\.clientMessageId/u);
  assert.match(js, /state\.pendingSend = \{ body, clientMessageId, conversationId: state\.active\?\.id \|\| null \}/u);
  assert.match(js, /body: \{ body, client_message_id: clientMessageId \}/u);
  assert.match(js, /id="retry-send"/u);
  assert.match(js, /run\.retrySendKept/u);
});

test('workspace chat hydrates stored run history and exposes explicit task-proposal actions', () => {
  const js = workspaceJs();
  assert.match(js, /\/api\/client\/workspace\/runs\/\$\{encodeURIComponent\(runId\)\}\/history\?limit=200&after=/u);
  assert.match(js, /function activityFromEvent\(event\)/u);
  assert.match(js, /type === "task\.proposed"/u);
  assert.match(js, /data-task-action="\$\{esc\(runId\)\}"/u);
  assert.match(js, /\/tasks`, \{\s*method: "POST",\s*body: \{ event_seq: seq \}/u);
  assert.match(js, /activity\.taskActionNotAllowed/u);
  assert.match(js, /activity\.proposalUnavailable/u);
  assert.match(js, /run\.noErrorCode/u);
  assert.match(js, /api\/client\/workspace\/runs\?/u);
  assert.match(js, /seenSeq\.has\(seq\)/u, 'stream events dedupe by sequence number');
});

test('artifact card and preview HTML render only in sandboxed iframes and text previews use textContent', () => {
  const js = workspaceJs();
  assert.match(js, /<iframe class="artifact-frame" sandbox="" referrerpolicy="no-referrer"/u);
  assert.match(js, /srcdoc="\$\{esc\(cardHtml\)\}"/u);
  assert.match(js, /frame\.setAttribute\("sandbox", ""\)/u);
  assert.match(js, /frame\.srcdoc = text/u);
  assert.match(js, /pre\.textContent = text/u);
  assert.match(js, /delivery_confirmed/u);
  assert.match(js, /files\.deliveryUnconfirmed/u);
  assert.doesNotMatch(js, /<iframe(?![^>]*sandbox)/u, 'every iframe template is sandboxed');
});

test('workspace knowledge and files state their real limits instead of faking delete, upload, or delivery', () => {
  const js = workspaceJs();
  assert.match(js, /api\("\/api\/client\/knowledge"\)/u);
  assert.match(js, /method: "PUT"/u);
  assert.doesNotMatch(js, /method: "DELETE"[^}]*knowledge/u, 'knowledge UI does not claim delete');
  assert.doesNotMatch(js, /knowledge[^`]*type="file"|type="file"[^`]*knowledge/u, 'knowledge UI does not claim upload');
  assert.match(js, /files\.noUpload/u);
  assert.match(js, /knowledge\.limits/u);
  const dict = workspaceDict();
  assert.match(dict, /"knowledge\.limits":\s*\["[^"]*الحذف[^"]*",\s*"[^"]*Deleting entries[^"]*"\]/u);
  assert.match(dict, /"files\.noUpload":\s*\["[^"]*رفع الملفات غير متاح[^"]*",\s*"[^"]*File upload is not available[^"]*"\]/u);
  assert.match(dict, /"files\.emailUnavailable":\s*\["[^"]*غير مهيأ[^"]*",\s*"[^"]*not configured[^"]*"\]/u);
  assert.match(dict, /"activity\.taskActionFailed":\s*\["[^"]*تعذر[^"]*",\s*"[^"]*task action failed[^"]*"\]/u);
});

test('workspace search is debounced text search with stale-response protection and scope validation', () => {
  const js = workspaceJs();
  assert.match(js, /api\("\/api\/client\/search\?" \+ params\)/u);
  assert.match(js, /setTimeout\(runSearch, 350\)/u);
  assert.match(js, /current !== requestSeq \|\| token !== state\.routeToken/u);
  assert.match(js, /query\.length < 2/u);
  assert.match(js, /query\.length > 120/u);
  assert.match(js, /data-open-knowledge/u);
  const dict = workspaceDict();
  assert.match(dict, /"search\.subtitle":\s*\["[^"]*لا يدّعي البحث الدلالي[^"]*",\s*"[^"]*does not claim semantic search[^"]*"\]/u);
});

test('workspace CSS keeps logical RTL/LTR properties, mobile layout, focus-visible and touch targets', () => {
  const css = workspaceCss();
  assert.match(css, /inset-inline-start:/u);
  assert.match(css, /border-inline-start:/u);
  assert.match(css, /@media \(max-width: 640px\)/u);
  assert.match(css, /@media \(max-width: 900px\)/u);
  assert.match(css, /@media \(max-width: 640px\)[\s\S]*?#tenant-badge,[\s\S]*?#contract-chip \{ display: none; \}/u);
  assert.match(css, /@media \(hover: none\) and \(pointer: coarse\)[\s\S]*?\.app-topbar \.ws-btn,[\s\S]*?\.app-brand \{ min-height: 44px; \}/u);
  assert.match(css, /@media \(hover: none\) and \(pointer: coarse\)[\s\S]*?min-height: 44px/u);
  assert.match(css, /:focus-visible/u);
  assert.match(css, /\.workspace-app \[hidden\] \{ display: none !important; \}/u);
  assert.match(css, /\.artifact-frame \{[\s\S]*?inline-size: 100%/u);
});

test('every static workspace translation key exists in both languages', () => {
  const js = workspaceJs();
  const dict = workspaceDict();
  const keys = new Set([...dict.matchAll(/^\s{4}(?:"([^"]+)"|([A-Za-z_$][\w$]*)):\s*\[/gmu)].map(match => match[1] || match[2]));
  const used = [...js.matchAll(/\bt\("([^"$]+)"\)/gu)].map(match => match[1]);
  for (const key of new Set(used)) assert.ok(keys.has(key), 'missing workspace translation key: ' + key);
});

test('new workspace bilingual strings have both Arabic and English entries', () => {
  const dict = workspaceDict();
  const required = [
    'files.noUpload', 'files.emailUnavailable', 'files.emailResult', 'files.deliveryUnconfirmed',
    'knowledge.limits', 'knowledge.roleUnavailable', 'search.subtitle', 'search.empty',
    'agent.select', 'agent.runtimeNote', 'activity.taskActionNotAllowed', 'activity.taskActionUnavailable',
    'run.retrySendKept', 'run.noErrorCode', 'tasks.runs', 'tasks.runDetail', 'delivery.accepted',
  ];
  for (const key of required) {
    const line = dict.split('\n').find(entry => entry.includes(`"${key}":`));
    assert.ok(line, 'missing dictionary key ' + key);
    const values = [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]);
    assert.ok(values.length >= 3, key + ' must have key + ar + en');
    assert.ok(values[1].trim().length > 0 && values[2].trim().length > 0, key + ' must be bilingual');
    assert.notEqual(values[1], values[2], key + ' should be translated, not duplicated');
  }
});

// --- Voice call page (generated in src/index.ts, styled by voice.css) ---

test('the voice call page has announced state, a text alternative and recovery controls', () => {
  const source = readFileSync(root + 'src/index.ts', 'utf8');
  // State is announced, never conveyed by colour or the waveform alone.
  assert.match(source, /id="call-phase" aria-live="polite"/u);
  assert.match(source, /id="call-result" role="status"/u);
  assert.match(source, /id="status" role="status"/u);
  assert.match(source, /id="callBtn"[^>]*aria-describedby="status"[^>]*aria-busy/u);
  // A bounded live transcript and a typed turn are alternatives to speaking.
  assert.match(source, /id="transcriptLog" role="log" aria-live="polite"/u);
  assert.match(source, /id="textTurnForm"/u);
  assert.match(source, /<label for="textTurn">/u);
  assert.match(readFileSync(root + 'src/agent.ts', 'utf8'), /control\.type === "text"/u, 'the agent accepts typed turns');
  // Interruption, termination and retry are real, labelled controls.
  assert.match(source, /id="callControls" role="group" aria-label=/u);
  assert.match(source, /id="interruptBtn"[^>]*aria-keyshortcuts="Escape"/u);
  assert.match(source, /id="muteBtn"[^>]*aria-pressed="false"/u);
  assert.match(source, /id="retryBtn"/u);
  assert.match(source, /id="continueTextBtn"/u);
  assert.match(source, /id="timer" role="timer" aria-live="off"/u);
  // Consent is explicit and recorded before the call is admitted.
  assert.match(source, /id="voice-privacy-ack"/u);
  assert.match(source, /privacy_ack:document\.getElementById\('voice-privacy-ack'\)\.checked/u);
  assert.match(source, /id="private-contact" aria-labelledby="private-contact-title"/u);
});

test('voice.css keeps visible focus, reduced motion and 44px targets', () => {
  const css = readFileSync(root + 'public/css/voice.css', 'utf8');
  assert.match(css, /:focus-visible/u);
  assert.match(css, /@media\s*\(prefers-reduced-motion:reduce\)/u);
  assert.match(css, /min-block-size: 44px/u);
  assert.match(css, /\.transcript-log[\s\S]*?overflow: auto/u);
});
