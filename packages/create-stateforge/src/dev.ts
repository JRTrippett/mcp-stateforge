import { main } from './cli.js';

/**
 * Dev-only entry point. `bin/create-stateforge.js` calls `main` after the
 * package is built (importing from `dist/cli.js`); this does the same thing
 * against the source directly, so `pnpm dev` works without a build step.
 */
main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
