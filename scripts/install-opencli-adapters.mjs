import { mkdir, copyFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
for (const site of ['facebook','reddit']) {
  const dest = join(homedir(), '.opencli', 'clis', site);
  await mkdir(dest, { recursive: true });
  await copyFile(fileURLToPath(new URL('../adapters/opencli/'+site+'/atlas-read.js', import.meta.url)), join(dest, 'atlas-read.js'));
}
console.log('Installed Atlas Facebook and Reddit read adapters.');
