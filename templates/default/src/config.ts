/**
 * Configuration, read once at module load.
 *
 * Everything has a working default so `npm run dev` needs no `.env` at all;
 * `.env.example` documents the knobs that matter in production.
 */

function str(name: string, fallback: string): string {
    const value = process.env[name];
    return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function int(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) {
        throw new Error(`Environment variable ${name} must be an integer, got "${raw}".`);
    }
    return parsed;
}

function bool(name: string, fallback: boolean): boolean {
    const raw = process.env[name]?.trim().toLowerCase();
    if (raw === undefined || raw === '') return fallback;
    return ['1', 'true', 'yes', 'on'].includes(raw);
}

const nodeEnv = str('NODE_ENV', 'development');
const isProduction = nodeEnv === 'production';

export const config = {
    nodeEnv,
    isProduction,

    port: int('PORT', 3000),
    /** Loopback by default: an MCP dev server should not be reachable from the LAN. */
    host: str('HOST', '127.0.0.1'),

    serverName: str('MCP_SERVER_NAME', '{{projectName}}'),
    serverVersion: str('MCP_SERVER_VERSION', '0.1.0'),

    store: str('STATEFORGE_STORE', 'memory') as 'memory' | 'redis',
    redisUrl: str('REDIS_URL', 'redis://127.0.0.1:6379'),
    redisKeyPrefix: str('REDIS_KEY_PREFIX', 'stateforge:'),

    /** How long a handle stays resolvable. One hour is a sane cart lifetime. */
    stateTtlMs: int('STATEFORGE_STATE_TTL_MS', 60 * 60 * 1000),

    /**
     * The inspector exposes raw state and unauthenticated tool calls. It is on
     * by default in development and must be opted into anywhere else.
     */
    inspectorEnabled: bool('STATEFORGE_INSPECTOR', !isProduction)
} as const;

if (config.store !== 'memory' && config.store !== 'redis') {
    throw new Error(`STATEFORGE_STORE must be "memory" or "redis", got "${config.store}".`);
}
