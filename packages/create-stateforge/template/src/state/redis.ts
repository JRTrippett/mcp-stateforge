import {
    StateNotFoundError,
    StateVersionConflictError,
    type ListOptions,
    type StateRecord,
    type StateStore,
    type WriteOptions
} from './types.js';

/**
 * Redis-backed StateStore — the one to use once more than one process serves
 * traffic, which on a serverless platform is immediately.
 *
 * `ioredis` is an OPTIONAL dependency of this template. If you scaffolded with
 * `--store memory`, install it before switching:
 *
 *     npm install ioredis
 *
 * The import below is dynamic for exactly that reason: the module is only
 * loaded when `STATEFORGE_STORE=redis`, so a memory-only project never needs
 * the package on disk.
 */

/** The slice of the ioredis surface this store uses, so we need no type import. */
interface RedisLike {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, mode: 'PX', ttl: number): Promise<unknown>;
    set(key: string, value: string): Promise<unknown>;
    del(key: string): Promise<number>;
    scan(cursor: string, matchToken: 'MATCH', pattern: string, countToken: 'COUNT', count: number): Promise<[string, string[]]>;
    mget(...keys: string[]): Promise<(string | null)[]>;
    eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
    quit(): Promise<unknown>;
}

/**
 * Compare-and-swap in one round trip. Redis is single-threaded per command, so
 * a Lua script is the whole concurrency story: read, compare version, write.
 *
 * KEYS[1] = full redis key
 * ARGV[1] = serialized record
 * ARGV[2] = expected version, or "-1" to skip the check
 * ARGV[3] = ttl in milliseconds, or "0" for no expiry
 */
const CAS_SCRIPT = `
local existing = redis.call('GET', KEYS[1])
local expected = tonumber(ARGV[2])
if expected >= 0 then
    local actual = 0
    if existing then actual = tonumber(cjson.decode(existing)['version']) or 0 end
    if actual ~= expected then return { 'conflict', tostring(actual) } end
end
local ttl = tonumber(ARGV[3])
if ttl > 0 then
    redis.call('SET', KEYS[1], ARGV[1], 'PX', ttl)
else
    redis.call('SET', KEYS[1], ARGV[1])
end
return { 'ok', '' }
`;

export interface RedisStateStoreOptions {
    url: string;
    /** Namespace prefix so several apps can share one Redis. */
    keyPrefix?: string;
    defaultTtlMs?: number;
    /** Injected in tests; production passes nothing and we construct ioredis. */
    client?: RedisLike;
}

export class RedisStateStore implements StateStore {
    readonly kind = 'redis';

    readonly #options: RedisStateStoreOptions;
    readonly #prefix: string;
    readonly #defaultTtlMs: number;
    #client: RedisLike | undefined;

    private constructor(options: RedisStateStoreOptions) {
        this.#options = options;
        this.#prefix = options.keyPrefix ?? 'stateforge:';
        this.#defaultTtlMs = options.defaultTtlMs ?? 60 * 60 * 1000;
        this.#client = options.client;
    }

    static async connect(options: RedisStateStoreOptions): Promise<RedisStateStore> {
        const store = new RedisStateStore(options);
        await store.#connect();
        return store;
    }

    async get<T>(key: string): Promise<StateRecord<T> | null> {
        const raw = await (await this.#connect()).get(this.#key(key));
        // Redis expires keys for us, so a miss and an expiry are the same thing here.
        return raw === null ? null : (JSON.parse(raw) as StateRecord<T>);
    }

    async set<T>(key: string, value: T, options: WriteOptions = {}): Promise<StateRecord<T>> {
        const client = await this.#connect();
        const existing = await this.get<T>(key);

        const now = Date.now();
        const ttlMs = options.ttlMs ?? this.#defaultTtlMs;
        const record: StateRecord<T> = {
            key,
            value,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            expiresAt: ttlMs > 0 ? now + ttlMs : null,
            version: (existing?.version ?? 0) + 1
        };

        const expected = options.ifVersion ?? -1;
        const result = (await client.eval(
            CAS_SCRIPT,
            1,
            this.#key(key),
            JSON.stringify(record),
            String(options.ifVersion ?? -1),
            String(Math.max(ttlMs, 0))
        )) as [string, string];

        if (result[0] === 'conflict') {
            throw new StateVersionConflictError(key, expected, Number(result[1]));
        }
        return record;
    }

    async update<T>(key: string, mutate: (current: T) => T, options: WriteOptions = {}): Promise<StateRecord<T>> {
        // Optimistic concurrency with bounded retries. Under contention the CAS
        // fails, we re-read, and the mutator runs again against fresh state —
        // which is why `mutate` is required to be pure.
        const attempts = 5;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            const existing = await this.get<T>(key);
            if (!existing) throw new StateNotFoundError(key);

            if (options.ifVersion !== undefined && existing.version !== options.ifVersion) {
                throw new StateVersionConflictError(key, options.ifVersion, existing.version);
            }

            const ttlMs = options.ttlMs ?? (existing.expiresAt === null ? 0 : Math.max(existing.expiresAt - Date.now(), 1));

            try {
                return await this.set(key, mutate(existing.value), { ttlMs, ifVersion: existing.version });
            } catch (error) {
                if (!(error instanceof StateVersionConflictError) || attempt === attempts) throw error;
            }
        }
        throw new StateVersionConflictError(key, -1, -1);
    }

    async delete(key: string): Promise<boolean> {
        return (await (await this.#connect()).del(this.#key(key))) > 0;
    }

    async list(options: ListOptions = {}): Promise<StateRecord<unknown>[]> {
        const client = await this.#connect();
        const pattern = `${this.#prefix}${options.prefix ?? ''}*`;
        const limit = options.limit ?? 500;

        // SCAN, never KEYS: KEYS blocks the server for the length of the scan.
        const keys: string[] = [];
        let cursor = '0';
        do {
            const [next, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 250);
            cursor = next;
            keys.push(...batch);
        } while (cursor !== '0' && keys.length < limit);

        if (keys.length === 0) return [];

        const values = await client.mget(...keys.slice(0, limit));
        return values
            .filter((raw): raw is string => raw !== null)
            .map(raw => JSON.parse(raw) as StateRecord<unknown>)
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    async clear(): Promise<void> {
        const client = await this.#connect();
        const records = await this.list({ limit: 10_000 });
        await Promise.all(records.map(record => client.del(this.#key(record.key))));
    }

    async close(): Promise<void> {
        const client = this.#client;
        this.#client = undefined;
        // A store built around an injected client does not own its lifetime.
        if (client && !this.#options.client) await client.quit();
    }

    #key(key: string): string {
        return `${this.#prefix}${key}`;
    }

    async #connect(): Promise<RedisLike> {
        if (this.#client) return this.#client;

        // Held in a variable so TypeScript does not try to resolve the module at
        // compile time — a memory-only project has no `ioredis` on disk.
        const specifier = 'ioredis';
        let Redis: new (url: string) => RedisLike;
        try {
            ({ default: Redis } = (await import(specifier)) as { default: new (url: string) => RedisLike });
        } catch {
            throw new Error(
                'STATEFORGE_STORE=redis requires the `ioredis` package. Install it with `npm install ioredis`.'
            );
        }

        this.#client = new Redis(this.#options.url);
        return this.#client;
    }
}
