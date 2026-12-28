// Resolve hook for running the TypeScript sources directly under `node --test`.
// The source files use bundler-style extensionless relative imports; Node's ESM
// resolver needs the extension. This hook only appends .ts/.mjs/.js when the
// specifier is relative and has no extension. It does not change any module.
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && !/\.[cm]?[jt]sx?$|\.json$/.test(specifier)) {
    for (const ext of ['.ts', '.mjs', '.js']) {
      const candidate = new URL(specifier + ext, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(specifier + ext, context);
    }
    for (const ext of ['.ts', '.mjs', '.js']) {
      const candidate = new URL(specifier.replace(/\/$/u, '') + '/index' + ext, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(specifier.replace(/\/$/u, '') + '/index' + ext, context);
    }
  }
  return next(specifier, context);
}
