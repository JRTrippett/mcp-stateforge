import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyTemplate, applyTokens } from './fsx.js';
import { CliError } from './errors.js';
import type { StoreChoice } from './args.js';

export interface ScaffoldInput {
    targetDirectory: string;
    projectName: string;
    description: string;
    store: StoreChoice;
    cliVersion: string;
}

/** The MCP spec revision this template targets. Bump alongside the SDK. */
export const MCP_PROTOCOL_VERSION = '2026-07-28';

/**
 * Locates the template directory. Published installs read `template/` from the
 * package root (written by `scripts/copy-template.js` at build time); running
 * from source falls back to the monorepo's `templates/default`.
 */
export function resolveTemplateDirectory(): string {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const candidates = [
        resolve(here, '../template'), // published: dist/ or src/ -> package root
        resolve(here, '../../template'), // nested build output
        resolve(here, '../../../templates/default'), // monorepo checkout, from src/ or dist/
        resolve(here, '../../../../templates/default') // monorepo checkout, from a nested build output
    ];

    const found = candidates.find(candidate => existsSync(join(candidate, 'package.json')));
    if (!found) {
        throw new CliError(
            'Could not locate the project template.',
            'If you are running from a checkout, run `pnpm build` in packages/create-stateforge first.'
        );
    }
    return found;
}

export async function scaffold(input: ScaffoldInput): Promise<string[]> {
    const template = resolveTemplateDirectory();
    const files = await copyTemplate(template, input.targetDirectory);

    await applyTokens(input.targetDirectory, {
        projectName: input.projectName,
        projectDescription: input.description,
        mcpProtocolVersion: MCP_PROTOCOL_VERSION,
        stateforgeVersion: input.cliVersion,
        year: String(new Date().getFullYear())
    });

    await configureStore(input.targetDirectory, input.store);
    return files;
}

/**
 * The template ships with both stores wired up; the choice only decides which
 * one `.env` selects by default and whether `ioredis` is a declared dependency.
 * Keeping both files on disk means switching later is an env var, not a rewrite.
 */
async function configureStore(directory: string, store: StoreChoice): Promise<void> {
    const envPath = join(directory, '.env.example');
    const env = await readFile(envPath, 'utf8');
    await writeFile(envPath, env.replace(/^STATEFORGE_STORE=.*$/m, `STATEFORGE_STORE=${store}`), 'utf8');

    if (store !== 'redis') return;

    const packagePath = join(directory, 'package.json');
    const manifest = JSON.parse(await readFile(packagePath, 'utf8')) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
    };

    // Promote ioredis from optional to required so `npm install` actually fetches it.
    const version = manifest.optionalDependencies?.ioredis ?? '^5.4.1';
    delete manifest.optionalDependencies?.ioredis;
    if (manifest.optionalDependencies && Object.keys(manifest.optionalDependencies).length === 0) {
        delete manifest.optionalDependencies;
    }
    manifest.dependencies = { ...manifest.dependencies, ioredis: version };

    await writeFile(packagePath, `${JSON.stringify(manifest, null, 4)}\n`, 'utf8');
}
