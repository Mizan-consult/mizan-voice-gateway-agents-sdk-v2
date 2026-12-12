// Shared harness for the focused P0 reliability tests: an in-memory SQLite
// database behind a minimal D1 adapter, and an esbuild bundler that loads the
// real TypeScript modules as importable ESM data URLs.
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const CONTACT_ENC_KEY = 'a'.repeat(64);
export const SESSION_SECRET = 'test-session-secret-0123456789abcdef';

const SCHEMA_FILES = ['schema.sql'];
const EXTRA_FILES = ['migration-messenger.sql', 'migration-whatsapp.sql'];

export function openDatabase({extras = []} = {}) {
  const db = new DatabaseSync(':memory:');
  for (const file of SCHEMA_FILES) db.exec(fs.readFileSync(root + file, 'utf8'));
  const migrations = fs.readdirSync(root)
    .filter(name => /^migration-0\d+\.sql$/.test(name))
    .sort();
  for (const file of migrations) db.exec(fs.readFileSync(root + file, 'utf8'));
  for (const file of [...EXTRA_FILES, ...extras]) {
    if (fs.existsSync(root + file)) db.exec(fs.readFileSync(root + file, 'utf8'));
  }
  return db;
}

// Minimal D1 adapter over node:sqlite matching the shape the Worker code uses.
export function d1Adapter(db) {
  return {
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
    // D1 batches are transactional; mirror that with one SQLite transaction.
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
}

const STUB_MODULES = {
  '@langfuse/otel': 'export const LangfuseSpanProcessor = class {}; export default {};',
  '@opentelemetry/api': `export const ROOT_CONTEXT = {}; export const trace = () => ({});
    export const SpanStatusCode = {}; export default {};`,
  '@opentelemetry/sdk-trace-base': 'export const BasicTracerProvider = class {}; export default {};',
};

// Bundle a source module (and its real dependencies) and import it. Third-party
// telemetry packages and Node builtins are stubbed because the tested code
// paths never touch them; everything under src/lib stays real.
export async function bundleModule(entry) {
  const result = await build({
    entryPoints: [root + entry],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    logLevel: 'silent',
    banner: {js: `import {createRequire as __createRequire} from 'node:module';
      const require = __createRequire(${JSON.stringify(root + 'package.json')});`},
    plugins: [{
      name: 'reliability-test-stubs',
      setup(b) {
        b.onResolve({filter: /^(fs|os|path)$/}, args => ({path: 'node:' + args.path, external: true}));
        b.onResolve({filter: /^(@opentelemetry\/|@langfuse\/)/}, args =>
          args.path in STUB_MODULES ? {path: args.path, namespace: 'stub'} : {path: args.path, external: true});
        b.onLoad({filter: /.*/, namespace: 'stub'}, args => ({contents: STUB_MODULES[args.path], loader: 'js'}));
      },
    }],
  });
  const text = result.outputFiles[0].text;
  return import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'));
}

// An in-memory stand-in for the Cloudflare Queue producer binding.
export function fakeQueue() {
  return {
    sent: [],
    batches: [],
    send(body) { this.sent.push(body); return Promise.resolve(); },
    sendBatch(batch) { this.batches.push(batch); return Promise.resolve(); },
  };
}
