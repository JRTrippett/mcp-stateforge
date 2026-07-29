// `tsc` only emits JavaScript, so the inspector's HTML has to be copied into
// dist by hand. Runs as part of `npm run build`.
import { cp, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(root, 'dist/inspector');

await mkdir(target, { recursive: true });
await cp(resolve(root, 'src/inspector/index.html'), resolve(target, 'index.html'));
console.log('copied src/inspector/index.html -> dist/inspector/index.html');
