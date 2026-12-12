// The migration runner must never touch a remote/production database without
// an explicit, confirmed target. These tests only exercise refusal paths; they
// never let a remote migration execute.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';

const run = (...args) => {
  const env = {...process.env};
  delete env.MIZAN_ALLOW_PRODUCTION_MIGRATIONS;
  return spawnSync(process.execPath, ['scripts/db.mjs', ...args], {cwd: resolve(import.meta.dirname, '..'), env, encoding: 'utf8'});
};

test('remote writes are refused without --production', () => {
  const result = run('apply', 'migration-029.sql', '--remote');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /require --production/u);
});

test('remote apply-all is refused without --production', () => {
  const result = run('apply-all', '--remote');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /require --production/u);
});

test('production writes require the environment confirmation', () => {
  const result = run('apply', 'migration-029.sql', '--remote', '--production');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1/u);
});

test('only repository migration files can be applied', () => {
  const result = run('apply', '../package.json', '--local');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not a repository migration file/u);
});

test('unknown commands print usage and fail', () => {
  const result = run('drop-everything');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage/u);
});
