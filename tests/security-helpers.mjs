// Shared harness for the focused security regression tests:
// real schema/migrations in an in-memory D1-shaped database, and the real
// TypeScript modules bundled with esbuild (the repo has extensionless imports).
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';

const root = new URL('..', import.meta.url).pathname;

export function memoryDb(files) {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(root + 'schema.sql', 'utf8'));
  for (const file of fs.readdirSync(root).filter(name => /^migration-0\d+\.sql$/.test(name)).sort()) {
    db.exec(fs.readFileSync(root + file, 'utf8'));
  }
  for (const file of files ?? []) db.exec(fs.readFileSync(root + file, 'utf8'));
  const d1 = {
    prepare(sql) {
      let args = [];
      const statement = () => db.prepare(sql);
      return {
        bind(...values) { args = values; return this; },
        async first() { return statement().get(...args) ?? null; },
        async all() { return {results: statement().all(...args)}; },
        async run() { const result = statement().run(...args); return {meta: {changes: result.changes}}; },
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return {db, d1};
}

export async function bundleModule(entry) {
  const result = await build({
    entryPoints: [root + entry], bundle: true, format: 'esm', platform: 'node', write: false,
    external: ['node:*'],
    // Some CommonJS dependencies call require() at runtime; give the ESM bundle
    // a require() rooted in the repository so those calls keep resolving.
    banner: {js: `import {createRequire as __createRequire} from 'node:module';\nconst require = __createRequire(process.cwd() + '/security-test-bundle.cjs');`},
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
}

// Matches privateVoiceKey() in src/lib/voice-access.ts.
export async function privateKey(secret, value) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode('voice-ip:v1:' + value)));
  return btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const now = () => Math.floor(Date.now() / 1000);
