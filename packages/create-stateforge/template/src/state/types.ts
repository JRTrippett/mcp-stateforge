/**
 * The StateStore contract.
 *
 * Under the 2026-07-28 MCP spec there is no protocol session: every request is
 * self-describing and may land on any instance behind a round-robin load
 * balancer. Anything a tool needs to remember between calls therefore lives
 * here, behind a key the model was explicitly handed (see `./handles.ts`).
 *
 * The interface is intentionally small — get / set / update / delete / list /
 * clear — because everything in it has to be implementable on Redis, DynamoDB,
 * Cloudflare KV, or Postgres without heroics.
 */

/** Metadata the store keeps alongside a value. */
export interface StateRecord<T = unknown> {
    key: string;
    value: T;
    /** Epoch milliseconds. */
    createdAt: number;
    updatedAt: number;
    /** Epoch milliseconds, or `null` when the record never expires. */
    expiresAt: number | null;
    /**
     * Incremented on every write. Pass it back as `ifVersion` to get
     * compare-and-swap semantics instead of last-write-wins.
     */
    version: number;
}

export interface WriteOptions {
    /** Lifetime from now, in milliseconds. Omit to use the store's default. */
    ttlMs?: number;
    /** Reject the write unless the stored record is still at this version. */
    ifVersion?: number;
}

export interface ListOptions {
    /** Only return keys starting with this prefix, e.g. `cart_`. */
    prefix?: string;
    limit?: number;
}

export interface StateStore {
    /** Returns `null` for both "never existed" and "expired". */
    get<T>(key: string): Promise<StateRecord<T> | null>;

    /** Creates or replaces a record. */
    set<T>(key: string, value: T, options?: WriteOptions): Promise<StateRecord<T>>;

    /**
     * Read-modify-write in one call. Implementations are expected to make this
     * atomic with respect to other `update` calls on the same key; the mutator
     * may therefore be invoked more than once and must stay pure.
     *
     * Throws {@link StateNotFoundError} when the key is absent.
     */
    update<T>(key: string, mutate: (current: T) => T, options?: WriteOptions): Promise<StateRecord<T>>;

    /** Returns `false` when the key was already gone. */
    delete(key: string): Promise<boolean>;

    /**
     * Enumerates records. This exists for the inspector and for tests — it is
     * not something a tool handler should reach for on a hot path, and some
     * backends implement it with a scan.
     */
    list(options?: ListOptions): Promise<StateRecord<unknown>[]>;

    /** Drops everything. Guarded behind the inspector's debug routes. */
    clear(): Promise<void>;

    /** Releases connections. Safe to call more than once. */
    close(): Promise<void>;

    /** Human-readable backend name, surfaced in the inspector. */
    readonly kind: string;
}

export class StateNotFoundError extends Error {
    constructor(readonly key: string) {
        super(`No state found for key "${key}". It may have expired or never existed.`);
        this.name = 'StateNotFoundError';
    }
}

export class StateVersionConflictError extends Error {
    constructor(
        readonly key: string,
        readonly expected: number,
        readonly actual: number
    ) {
        super(`State "${key}" changed underneath you (expected version ${expected}, found ${actual}).`);
        this.name = 'StateVersionConflictError';
    }
}
