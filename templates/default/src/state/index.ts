import { MemoryStateStore } from './memory.js';
import { RedisStateStore } from './redis.js';
import type { StateStore } from './types.js';
import { config } from '../config.js';

export * from './types.js';
export * from './handles.js';
export { MemoryStateStore } from './memory.js';
export { RedisStateStore } from './redis.js';

/**
 * Builds the store named by `STATEFORGE_STORE`.
 *
 * This is the only place in the project that knows which backend is in play.
 * Everything downstream depends on the `StateStore` interface, so adding
 * DynamoDB or Cloudflare KV means one more `case` here and one new file.
 */
export async function createStateStore(): Promise<StateStore> {
    switch (config.store) {
        case 'redis':
            return RedisStateStore.connect({
                url: config.redisUrl,
                keyPrefix: config.redisKeyPrefix,
                defaultTtlMs: config.stateTtlMs
            });
        case 'memory':
            return new MemoryStateStore({ defaultTtlMs: config.stateTtlMs });
    }
}

/**
 * Module-level singleton.
 *
 * The MCP server *instance* is per-request (see `server.ts`), but the store's
 * connection pool must not be: opening a Redis connection per request is how
 * you exhaust a connection limit at low traffic. Build expensive things once at
 * module scope and close over them.
 */
let singleton: Promise<StateStore> | undefined;

export function getStateStore(): Promise<StateStore> {
    singleton ??= createStateStore();
    return singleton;
}

export async function closeStateStore(): Promise<void> {
    const pending = singleton;
    singleton = undefined;
    if (pending) await (await pending).close();
}
