// Build verification must work in CI and Cloudflare Git deployments without
// provisioning staging resources. This only performs a local Wrangler dry run.
// Real staging deployment remains explicitly guarded by staging:check.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
if (!fs.existsSync('node_modules/.bin/wrangler')) {
  console.error('BLOCKED: Wrangler not installed. Run npm ci with the reviewed lockfile.');
  process.exit(2);
}
if (!fs.existsSync('wrangler.toml')) {
  console.error('BLOCKED: production wrangler.toml missing from repository root. Check build root directory.');
  process.exit(2);
}
const check=spawnSync(process.execPath,['scripts/check-local-bundle.mjs'],{stdio:'inherit'});
process.exit(check.status??2);
