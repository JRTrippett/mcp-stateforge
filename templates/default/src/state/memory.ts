import { StateNotFoundError, StateVersionConflictError, type ListOptions, type StateRecord, type StateStore, type WriteOptions } from './types.js';

/**
 * In-memory StateStore for local development and tests.
 *
 * Correct on one process, useless on more than one — which is exactly the point
 * of keeping it behind the interface. Nothing above this file knows whether
 * state lives in a Map or in Redis, so moving to a shared backend is a one-line
 * change in `./index.ts`.
 *
 * Expiry is lazy (checked on read) plus a low-frequency sweep, so a forgotten
 * cart cannot pin memory forever in a long-running dev session.
 */
export class MemoryStateStore implements StateStore {
    readonly kind = 'memory';

    readonly #records = new Map<string, StateRecord<unknown>>();
    readonly #defaultTtlMs: number;
    readonly #sweepTimer: NodeJS.Timeout | undefined;

    /** Serializes `update` per key so read-modify-write cannot interleave. */
    readonly #locks = new Map<string, Promise<unknown>>();

    constructor(options: { defaultTtlMs?: number; sweepIntervalMs?: number } = {}) {
        this.#defaultTtlMs = options.defaultTtlMs ?? 60 * 60 * 1000;

        const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
        if (sweepIntervalMs > 0) {
            this.#sweepTimer = setInterval(() => this.#sweep(), sweepIntervalMs);
            // Never hold the process open for a cache sweep.
            this.#sweepTimer.unref?.();
        }
    }

    async get<T>(key: string): Promise<StateRecord<T> | null> {
        const record = this.#records.get(key);
        if (!record) return null;
        if (isExpired(record)) {
            this.#records.delete(key);
            return null;
        }
        return clone(record) as StateRecord<T>;
    }

    async set<T>(key: string, value: T, options: WriteOptions = {}): Promise<StateRecord<T>> {
        const existing = await this.get<T>(key);

        if (options.ifVersion !== undefined) {
            const actual = existing?.version ?? 0;
            if (actual !== options.ifVersion) {
                throw new StateVersionConflictError(key, options.ifVersion, actual);
            }
        }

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

        // Store a copy: callers must not be able to mutate the store by holding
        // on to the object they passed in.
        this.#records.set(key, clone(record));
        return record;
    }

    async update<T>(key: string, mutate: (current: T) => T, options: WriteOptions = {}): Promise<StateRecord<T>> {
        return this.#withLock(key, async () => {
            const existing = await this.get<T>(key);
            if (!existing) throw new StateNotFoundError(key);

            if (options.ifVersion !== undefined && existing.version !== options.ifVersion) {
                throw new StateVersionConflictError(key, options.ifVersion, existing.version);
            }

            const next = mutate(existing.value);
            // Preserve the original expiry unless the caller asked for a new TTL:
            // touching a cart should not silently extend its life.
            const ttlMs = options.ttlMs ?? (existing.expiresAt === null ? 0 : Math.max(existing.expiresAt - Date.now(), 1));
            return this.set(key, next, { ttlMs });
        });
    }

    async delete(key: string): Promise<boolean> {
        return this.#records.delete(key);
    }

    async list(options: ListOptions = {}): Promise<StateRecord<unknown>[]> {
        const { prefix, limit } = options;
        const results: StateRecord<unknown>[] = [];

        for (const record of this.#records.values()) {
            if (isExpired(record)) {
                this.#records.delete(record.key);
                continue;
            }
            if (prefix && !record.key.startsWith(prefix)) continue;
            results.push(clone(record));
        }

        results.sort((a, b) => b.updatedAt - a.updatedAt);
        return limit === undefined ? results : results.slice(0, limit);
    }

    async clear(): Promise<void> {
        this.#records.clear();
    }

    async close(): Promise<void> {
        if (this.#sweepTimer) clearInterval(this.#sweepTimer);
        this.#records.clear();
    }

    /** Test/inspector affordance: how many live records are held. */
    get size(): number {
        return this.#records.size;
    }

    async #withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
        // `previous` is stored already-caught, so it settles rather than rejects.
        const previous = this.#locks.get(key) ?? Promise.resolve();
        const current = previous.then(work);
        // Swallow rejections on the chain itself so one failed update does not
        // poison every later update of the same key.
        this.#locks.set(key, current.catch(() => undefined));
        try {
            return await current;
        } finally {
            if (this.#locks.get(key) === current) this.#locks.delete(key);
        }
    }

    #sweep(): void {
        for (const [key, record] of this.#records) {
            if (isExpired(record)) this.#records.delete(key);
        }
    }
}

function isExpired(record: StateRecord<unknown>): boolean {
    return record.expiresAt !== null && record.expiresAt <= Date.now();
}

function clone<T>(record: StateRecord<T>): StateRecord<T> {
    return { ...record, value: structuredClone(record.value) };
}
