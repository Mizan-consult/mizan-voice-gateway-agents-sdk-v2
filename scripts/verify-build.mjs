// Validate the exact production Wrangler configuration without deploying.
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
if (!existsSync('node_modules/wrangler/bin/wrangler.js') || !existsSync('wrangler.toml')) {
  console.error('Install the pinned dependencies and run from the repository root.');
  process.exit(2);
}
const outdir=mkdtempSync(join(tmpdir(),'mizan-build-'));
let status=2;
try {
  const result=spawnSync(process.execPath,['node_modules/wrangler/bin/wrangler.js','deploy','--dry-run','--config','wrangler.toml','--outdir',outdir],{stdio:'inherit',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  status=result.status??2;
} finally {rmSync(outdir,{recursive:true,force:true});}
process.exitCode=status;
