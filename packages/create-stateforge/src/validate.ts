import { CliError } from './errors.js';

/**
 * npm's own name rules, trimmed to what actually bites during scaffolding.
 * Returns a human-readable reason, or `null` when the name is fine.
 */
export function validateProjectName(name: string): string | null {
    if (name.length === 0) return 'Name cannot be empty.';
    if (name.length > 214) return 'Name must be 214 characters or fewer.';
    if (name.trim() !== name) return 'Name cannot start or end with whitespace.';
    if (name.startsWith('.') || name.startsWith('_')) return 'Name cannot start with "." or "_".';
    if (name !== name.toLowerCase()) return 'Name must be lowercase.';
    if (/[~)('!*\s]/.test(name)) return 'Name cannot contain spaces or any of: ~ ) ( \' ! *';
    if (!/^(?:@[a-z0-9-*~][a-z0-9-*._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(name)) {
        return 'Name must contain only lowercase letters, digits, and - _ . ~ (optionally scoped).';
    }
    return null;
}

export function assertProjectName(name: string): void {
    const reason = validateProjectName(name);
    if (reason) throw new CliError(`Invalid project name "${name}". ${reason}`);
}

/** Turns a directory name such as `My Shop/` into a usable npm package name. */
export function toProjectName(directory: string): string {
    const base = directory.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
    const normalized = base === '.' || base === '' ? 'stateforge-server' : base;
    return (
        normalized
            .toLowerCase()
            .replace(/[^a-z0-9-._~]+/g, '-')
            .replace(/^[-._~]+/, '')
            .replace(/[-._~]+$/, '') || 'stateforge-server'
    );
}
