import {readdirSync,statSync} from 'node:fs';
import {join,relative} from 'node:path';

const root = 'public';
const rawLimitBytes = 12 * 1024 * 1024;

function files(directory) {
  return readdirSync(directory,{withFileTypes:true}).flatMap(entry => {
    const path = join(directory,entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

const publicFiles = files(root);
const rawBytes = publicFiles.reduce((total,file) => total + statSync(file).size,0);
const largest = publicFiles
  .map(file => ({file:relative(root,file),bytes:statSync(file).size}))
  .sort((a,b) => b.bytes-a.bytes)
  .slice(0,10);

console.log(`Public assets: ${publicFiles.length} files, ${(rawBytes / 1024 / 1024).toFixed(2)} MiB`);
console.log('Largest assets:');
for(const item of largest) console.log(`  ${(item.bytes / 1024).toFixed(1)} KiB  ${item.file}`);

if(rawBytes > rawLimitBytes) {
  console.error(`Asset budget exceeded: ${(rawBytes / 1024 / 1024).toFixed(2)} MiB > ${(rawLimitBytes / 1024 / 1024).toFixed(2)} MiB`);
  process.exitCode=1;
}
