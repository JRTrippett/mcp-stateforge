import { readdir, mkdir, readFile, writeFile, rename, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Files ignored when deciding whether a target directory counts as "empty". */
const IGNORABLE = new Set(['.git', '.gitkeep', '.DS_Store', 'Thumbs.db', '.idea', '.vscode']);

export async function isDirectoryUsable(directory: string): Promise<boolean> {
    if (!existsSync(directory)) return true;
    const entries = await readdir(directory);
    return entries.every(entry => IGNORABLE.has(entry));
}

/**
 * npm strips a handful of dotfiles from published tarballs (`.gitignore` is the
 * notorious one), so the template stores them under a `_` prefix and we restore
 * the real names on the way out.
 */
const DOTFILE_PREFIX = '_';
const DOTFILES = new Set(['_gitignore', '_dockerignore', '_env.example', '_npmrc']);

export async function copyTemplate(from: string, to: string): Promise<string[]> {
    await mkdir(to, { recursive: true });
    await cp(from, to, {
        recursive: true,
        // IMPORTANT: test the path *relative to the template root*, not the
        // absolute path. A published package installed via npx lives inside a
        // real node_modules folder, so testing the absolute path here would
        // exclude every single file in the template, silently.
        filter: source => {
            const rel = relative(from, source);
            return !/(^|[\\/])(node_modules|dist|\.git|\.vercel|.*\.tsbuildinfo)([\\/]|$)/.test(rel);
        }
    });

    const written: string[] = [];
    for await (const file of walk(to)) {
        const name = file.split(sep).pop()!;
        if (DOTFILES.has(name)) {
            const renamed = join(file, '..', `.${name.slice(DOTFILE_PREFIX.length)}`);
            await rename(file, renamed);
            written.push(relative(to, renamed));
        } else {
            written.push(relative(to, file));
        }
    }
    return written.sort();
}

export async function* walk(directory: string): AsyncGenerator<string> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) {
            yield* walk(full);
        } else {
            yield full;
        }
    }
}

/** Extensions we are willing to run token substitution over. */
const TEXT_EXTENSIONS = /\.(ts|tsx|js|mjs|cjs|json|md|yaml|yml|html|css|txt|example|gitignore|dockerignore)$/i;
const TEXT_FILENAMES = new Set(['Dockerfile', '.gitignore', '.dockerignore', '.env.example', '.npmrc']);

export async function applyTokens(directory: string, tokens: Record<string, string>): Promise<void> {
    const pattern = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

    for await (const file of walk(directory)) {
        const name = file.split(sep).pop()!;
        if (!TEXT_EXTENSIONS.test(name) && !TEXT_FILENAMES.has(name)) continue;

        const original = await readFile(file, 'utf8');
        const replaced = original.replace(pattern, (match, key: string) => tokens[key] ?? match);
        if (replaced !== original) await writeFile(file, replaced, 'utf8');
    }
}
