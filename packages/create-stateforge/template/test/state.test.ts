import assert from 'node:assert/strict';
import { describe, it, after } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { MemoryStateStore } from '../src/state/memory.js';
import { StateNotFoundError, StateVersionConflictError } from '../src/state/types.js';
import { assertHandle, handlePrefix, isHandle, mintHandle, InvalidHandleError } from '../src/state/handles.js';

describe('handles', () => {
    it('mints a prefixed, unguessable handle', () => {
        const handle = mintHandle('cart');
        assert.match(handle, /^cart_[0-9a-f]{12}$/);
        assert.notEqual(mintHandle('cart'), mintHandle('cart'));
    });

    it('accepts only its own prefix', () => {
        const handle = mintHandle('cart');
        assert.ok(isHandle(handle, 'cart'));
        assert.ok(!isHandle(handle, 'order'));
    });

    it('rejects anything that is not a well-formed handle', () => {
        // The path-traversal case is the reason this validation exists at all:
        // a handle becomes a store key, so a malformed one must never get there.
        for (const bad of ['', 'cart', 'cart_', 'cart_xyz', 'cart_../../secret', 'CART_a1b2c3d4e5f6', 42, null]) {
            assert.ok(!isHandle(bad, 'cart'), `${String(bad)} should be rejected`);
        }
        assert.throws(() => assertHandle('cart_../../secret', 'cart'), InvalidHandleError);
    });

    it('reads its prefix back', () => {
        assert.equal(handlePrefix('cart_a1b2c3d4e5f6'), 'cart');
        assert.equal(handlePrefix('nope'), null);
    });
});

describe('MemoryStateStore', () => {
    const stores: MemoryStateStore[] = [];
    const makeStore = (options?: ConstructorParameters<typeof MemoryStateStore>[0]) => {
        const store = new MemoryStateStore({ sweepIntervalMs: 0, ...options });
        stores.push(store);
        return store;
    };

    after(async () => {
        await Promise.all(stores.map(store => store.close()));
    });

    it('round-trips a value with metadata', async () => {
        const store = makeStore();
        const written = await store.set('cart_1', { lines: [] });
        assert.equal(written.version, 1);
        assert.equal(written.key, 'cart_1');

        const read = await store.get<{ lines: unknown[] }>('cart_1');
        assert.deepEqual(read?.value, { lines: [] });
    });

    it('returns null for a missing key', async () => {
        assert.equal(await makeStore().get('nope'), null);
    });

    it('stores a copy, not a reference', async () => {
        const store = makeStore();
        const value = { count: 1 };
        await store.set('k', value);
        value.count = 99;

        const read = await store.get<{ count: number }>('k');
        assert.equal(read?.value.count, 1, 'mutating the caller-held object must not change the store');
    });

    it('bumps the version on every write', async () => {
        const store = makeStore();
        await store.set('k', 1);
        await store.set('k', 2);
        assert.equal((await store.get('k'))?.version, 2);
    });

    it('preserves createdAt across writes', async () => {
        const store = makeStore();
        const first = await store.set('k', 1);
        await sleep(5);
        const second = await store.set('k', 2);
        assert.equal(second.createdAt, first.createdAt);
        assert.ok(second.updatedAt >= first.updatedAt);
    });

    it('expires a record once its TTL passes', async () => {
        const store = makeStore();
        await store.set('k', 'value', { ttlMs: 20 });
        assert.ok(await store.get('k'));
        await sleep(35);
        assert.equal(await store.get('k'), null);
    });

    it('keeps a record forever when ttlMs is 0', async () => {
        const store = makeStore();
        const record = await store.set('k', 'value', { ttlMs: 0 });
        assert.equal(record.expiresAt, null);
    });

    it('does not extend the TTL on update', async () => {
        const store = makeStore();
        const created = await store.set('k', 1, { ttlMs: 500 });
        await sleep(20);
        const updated = await store.update<number>('k', current => current + 1);
        assert.ok(updated.expiresAt !== null && created.expiresAt !== null);
        assert.ok(updated.expiresAt <= created.expiresAt + 5, 'touching a record should not renew its lifetime');
    });

    it('throws when updating a key that is gone', async () => {
        await assert.rejects(() => makeStore().update('nope', (n: number) => n), StateNotFoundError);
    });

    it('serializes concurrent updates so none are lost', async () => {
        const store = makeStore();
        await store.set('counter', 0);

        // Without the per-key lock in `update`, these interleave and the final
        // value is 1 rather than 50.
        await Promise.all(Array.from({ length: 50 }, () => store.update<number>('counter', current => current + 1)));

        assert.equal((await store.get<number>('counter'))?.value, 50);
    });

    it('enforces ifVersion', async () => {
        const store = makeStore();
        await store.set('k', 'a');
        await assert.rejects(() => store.set('k', 'b', { ifVersion: 99 }), StateVersionConflictError);
        await assert.doesNotReject(() => store.set('k', 'b', { ifVersion: 1 }));
    });

    it('lists newest first and filters by prefix', async () => {
        const store = makeStore();
        await store.set('cart_a', 1);
        await sleep(2);
        await store.set('cart_b', 2);
        await store.set('order_a', 3);

        const carts = await store.list({ prefix: 'cart_' });
        assert.deepEqual(
            carts.map(record => record.key),
            ['cart_b', 'cart_a']
        );
        assert.equal((await store.list()).length, 3);
        assert.equal((await store.list({ limit: 1 })).length, 1);
    });

    it('omits expired records from list', async () => {
        const store = makeStore();
        await store.set('live', 1, { ttlMs: 0 });
        await store.set('dying', 2, { ttlMs: 15 });
        await sleep(30);

        const keys = (await store.list()).map(record => record.key);
        assert.deepEqual(keys, ['live']);
    });

    it('reports whether a delete removed anything', async () => {
        const store = makeStore();
        await store.set('k', 1);
        assert.equal(await store.delete('k'), true);
        assert.equal(await store.delete('k'), false);
    });

    it('clears everything', async () => {
        const store = makeStore();
        await store.set('a', 1);
        await store.set('b', 2);
        await store.clear();
        assert.equal((await store.list()).length, 0);
    });
});
