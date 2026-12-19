// Focused verification for migration-026: company_tasks may have more than one
// delegated child, while parent links stay tenant-scoped and existing data,
// columns, defaults, checks and audit triggers are preserved.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

const root = new URL('..', import.meta.url).pathname;
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(root + 'schema.sql', 'utf8'));
// Replay 026 on the schema it was written for. Later migrations add columns
// after it (e.g. 038's failure_detail), and 026's fixed rebuild cannot know them.
for (const file of fs.readdirSync(root).filter(name => {
  const match = name.match(/^migration-0(\d+)\.sql$/u);
  return match && Number(match[1]) < 26;
}).sort()) {
  db.exec(fs.readFileSync(root + file, 'utf8'));
}

const columns = () => db.prepare('PRAGMA table_info(company_tasks)').all()
  .map(({name, type, notnull, dflt_value, pk}) => ({name, type, notnull, dflt_value, pk}));
const beforeColumns = columns();

db.exec(`
INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active'),('beta','Beta','active');
INSERT INTO company_tasks(id,tenant_slug,role,brief,state) VALUES
 ('parent-a','alpha','spec','root','running'),
 ('old-child','alpha','content','legacy child','queued'),
 ('task-b','beta','content','other tenant','queued');
UPDATE company_tasks SET parent_id='parent-a' WHERE id='old-child';
`);

db.exec(fs.readFileSync(root + 'migration-026.sql', 'utf8'));

// Same columns, types, defaults and primary key as before the rebuild.
assert.deepEqual(columns(), beforeColumns, 'column definition preserved');

// Existing rows and the existing parent link survive unchanged.
const rows = db.prepare('SELECT id,parent_id,state FROM company_tasks ORDER BY id').all();
assert.deepEqual(rows.map(row => row.id), ['old-child', 'parent-a', 'task-b']);
assert.equal(rows.find(row => row.id === 'old-child').parent_id, 'parent-a');
assert.equal(rows.find(row => row.id === 'old-child').state, 'queued');

// More than one child per parent is now accepted.
const insert = db.prepare('INSERT INTO company_tasks(id,tenant_slug,role,brief,parent_id) VALUES(?,?,?,?,?)');
insert.run('child-1', 'alpha', 'content', 'c1', 'parent-a');
insert.run('child-2', 'alpha', 'content', 'c2', 'parent-a');
insert.run('child-3', 'alpha', 'content', 'c3', 'parent-a');
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM company_tasks WHERE parent_id='parent-a'").get().n, 4);

// A parent link can never cross a tenant boundary (insert or update).
assert.throws(() => insert.run('bad-child', 'alpha', 'content', 'x', 'task-b'), /parent tenant mismatch/);
assert.throws(() => db.prepare("UPDATE company_tasks SET parent_id='task-b' WHERE id='child-1'").run(), /parent tenant mismatch/);

// Defaults and checks from the original table still apply.
assert.match(db.prepare("SELECT workspace_id FROM company_tasks WHERE id='child-1'").get().workspace_id, /^[a-f0-9]{32}$/);
assert.throws(() => db.prepare("UPDATE company_tasks SET failure_code='not_a_code' WHERE id='parent-a'").run());

// Audit triggers were recreated after the table rebuild.
const auditCount = () => db.prepare('SELECT COUNT(*) AS n FROM company_audit').get().n;
const beforeAudit = auditCount();
insert.run('child-4', 'alpha', 'content', 'c4', 'parent-a');
assert.equal(auditCount(), beforeAudit + 1, 'insert audit trigger');
db.prepare("UPDATE company_tasks SET state='review' WHERE id='child-4'").run();
assert.equal(auditCount(), beforeAudit + 2, 'transition audit trigger');

console.log('PASS company task multi-child: data preserved, no parent UNIQUE, tenant-scoped links, defaults/checks/audit triggers intact');
