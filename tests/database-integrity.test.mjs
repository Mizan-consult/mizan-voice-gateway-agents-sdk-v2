// Database schema integrity: authoritative migration sequence, fresh-install
// completeness, repeatable application, tenant isolation and multi-child
// company delegation. Runs the real SQL files against node:sqlite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {DatabaseSync} = require('node:sqlite');

// Keep this list identical to scripts/db.mjs: numbered migrations first, then
// the named Messenger/WhatsApp schemas.
const files = () => [
  'schema.sql',
  ...readdirSync('.').filter(f => /^migration-[\w-]+\.sql$/u.test(f))
    .sort((a, b) => {
      const n = f => { const m = f.match(/^migration-(\d+)/u); return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER; };
      return n(a) - n(b) || a.localeCompare(b);
    }),
];

function fresh({foreignKeys = false} = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
  for (const f of files()) db.exec(readFileSync(f, 'utf8'));
  return db;
}

const tables = db => new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name));

test('numbered migration sequence is contiguous', () => {
  const numbers = files().filter(f => /^migration-\d+/u.test(f)).map(f => Number(f.match(/\d+/u)[0]));
  assert.deepEqual(numbers, numbers.map((_, i) => numbers[0] + i));
  assert.equal(numbers[0], 1);
});

test('fresh database contains every authoritative table', () => {
  const db = fresh();
  const names = tables(db);
  for (const name of ['tenants', 'company_tasks', 'company_audit', 'customer_message_outcomes',
    'account_registrations', 'personal_messenger_links', 'personal_messenger_turns',
    'support_messages', 'voice_chat_messages', 'telegram_links', 'telegram_operator_grants',
    'owner_outbound_messages', 'hq_browser_node', 'hq_browser_jobs']) {
    assert.ok(names.has(name), `missing ${name}`);
  }
});

test('migration-029 is repeatable and preserves rows created lazily before it', () => {
  const db = new DatabaseSync(':memory:');
  for (const f of files().filter(f => Number(f.match(/\d+/u)?.[0] ?? 0) <= 28)) db.exec(readFileSync(f, 'utf8'));
  db.exec(`CREATE TABLE support_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_slug TEXT NOT NULL,
    role TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`);
  db.prepare(`INSERT INTO support_messages(tenant_slug, role, body) VALUES ('tenant-a','user','kept')`).run();
  db.exec(readFileSync('migration-029.sql', 'utf8'));
  db.exec(readFileSync('migration-029.sql', 'utf8'));
  assert.equal(db.prepare(`SELECT body FROM support_messages`).get().body, 'kept');
});

test('schema.sql is idempotent', () => {
  const db = fresh();
  db.exec(readFileSync('schema.sql', 'utf8'));
});

test('company tasks allow multiple children under one parent', () => {
  const db = fresh({foreignKeys: true});
  db.prepare(`INSERT INTO tenants(slug,name) VALUES ('tenant-a','A')`).run();
  db.prepare(`INSERT INTO company_tasks(id,tenant_slug,role,brief) VALUES ('p','tenant-a','orchestrator','parent')`).run();
  db.prepare(`INSERT INTO company_tasks(id,tenant_slug,parent_id,role,brief) VALUES ('c1','tenant-a','p','spec','one')`).run();
  db.prepare(`INSERT INTO company_tasks(id,tenant_slug,parent_id,role,brief) VALUES ('c2','tenant-a','p','build','two')`).run();
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM company_tasks WHERE parent_id='p'`).get().n, 2);
});

test('a company task can never reference another tenant parent', () => {
  const db = fresh({foreignKeys: true});
  db.prepare(`INSERT INTO tenants(slug,name) VALUES ('tenant-a','A'),('tenant-b','B')`).run();
  db.prepare(`INSERT INTO company_tasks(id,tenant_slug,role,brief) VALUES ('p','tenant-b','orchestrator','parent')`).run();
  assert.throws(() => db.prepare(
    `INSERT INTO company_tasks(id,tenant_slug,parent_id,role,brief) VALUES ('c','tenant-a','p','spec','cross')`).run(),
    /parent tenant mismatch/u);
  db.prepare(`INSERT INTO company_tasks(id,tenant_slug,parent_id,role,brief) VALUES ('c','tenant-b','p','spec','own')`).run();
  db.prepare(`INSERT INTO company_tasks(id,tenant_slug,role,brief) VALUES ('solo','tenant-a','spec','no parent')`).run();
  assert.throws(() => db.prepare(`UPDATE company_tasks SET parent_id='p' WHERE id='solo'`).run(), /parent tenant mismatch/u);
});

test('tenant foreign keys reject orphan rows', () => {
  const db = fresh({foreignKeys: true});
  assert.throws(() => db.prepare(`INSERT INTO company_tasks(id,tenant_slug,role,brief) VALUES ('x','missing','spec','b')`).run());
  db.prepare(`INSERT INTO tenants(slug,name) VALUES ('tenant-a','A')`).run();
  db.prepare(`INSERT INTO company_tasks(id,tenant_slug,role,brief) VALUES ('x','tenant-a','spec','b')`).run();
  // Deleting the tenant cascades, as declared in migration-009/026.
  db.prepare(`DELETE FROM tenants WHERE slug='tenant-a'`).run();
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM company_tasks`).get().n, 0);
});

test('two tenants keep their own company tasks and audit rows', () => {
  const db = fresh({foreignKeys: true});
  db.prepare(`INSERT INTO tenants(slug,name) VALUES ('tenant-a','A'),('tenant-b','B')`).run();
  db.prepare(`INSERT INTO company_tasks(id,tenant_slug,role,brief) VALUES ('a1','tenant-a','spec','a'),('b1','tenant-b','spec','b')`).run();
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug='tenant-a'`).get().n, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM company_audit WHERE tenant_slug='tenant-b'`).get().n, 1);
});
