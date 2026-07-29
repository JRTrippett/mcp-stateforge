#!/usr/bin/env node
// Thin launcher. Keeping the shebang out of the TypeScript build means the
// compiled output stays importable as a plain ES module (handy for tests).
import { main } from '../dist/cli.js';

main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
