// Copies templates/default into the package as `template/` at build time so the
// published tarball is self-contained. Run by `pnpm build`.
import { cp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, '../../../templates/default');
const target = resolve(here, '../template');

await rm(target, { recursive: true, force: true });
await cp(source, target, {
    recursive: true,
    filter: src => !/(^|[\\/])(node_modules|dist|\.vercel|\.git)([\\/]|$)/.test(src)
});
console.log(`copied ${source} -> ${target}`);
