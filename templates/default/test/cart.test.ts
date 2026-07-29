import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { addItem, checkout, createCart, removeItem, setQuantity, totals, CartError } from '../src/domain/cart.js';

/**
 * Domain rules, tested without a server, a store, or a network. This is the
 * payoff for keeping `src/domain` free of both the SDK and the StateStore.
 */
describe('cart domain', () => {
    const empty = () => createCart('cart_000000000000');

    it('starts empty', () => {
        const cart = empty();
        assert.equal(cart.lines.length, 0);
        assert.equal(cart.status, 'open');
        assert.deepEqual(totals(cart), { itemCount: 0, lineCount: 0, subtotalCents: 0 });
    });

    it('never mutates the cart it is given', () => {
        const before = empty();
        const after = addItem(before, 'TRV-MUG-01', 2);
        assert.equal(before.lines.length, 0, 'the input cart must be untouched');
        assert.equal(after.lines.length, 1);
    });

    it('merges a repeated SKU into one line', () => {
        const cart = addItem(addItem(empty(), 'TRV-MUG-01', 1), 'TRV-MUG-01', 2);
        assert.equal(cart.lines.length, 1);
        assert.equal(cart.lines[0]?.quantity, 3);
        assert.equal(totals(cart).subtotalCents, 3 * 2400);
    });

    it('normalizes SKU case', () => {
        const cart = addItem(empty(), 'trv-mug-01', 1);
        assert.equal(cart.lines[0]?.sku, 'TRV-MUG-01');
    });

    it('rejects an unknown SKU', () => {
        assert.throws(() => addItem(empty(), 'NOPE-01', 1), (error: CartError) => error.code === 'unknown_sku');
    });

    it('rejects a quantity above stock', () => {
        // GRIND-HND-01 has 3 in stock.
        assert.throws(() => addItem(empty(), 'GRIND-HND-01', 4), (error: CartError) => error.code === 'out_of_stock');
    });

    it('catches stock exhaustion across two adds, not just one', () => {
        const cart = addItem(empty(), 'GRIND-HND-01', 2);
        assert.throws(() => addItem(cart, 'GRIND-HND-01', 2), (error: CartError) => error.code === 'out_of_stock');
    });

    it('rejects a fractional quantity', () => {
        assert.throws(() => addItem(empty(), 'TRV-MUG-01', 1.5), (error: CartError) => error.code === 'bad_quantity');
    });

    it('sets an absolute quantity', () => {
        const cart = setQuantity(addItem(empty(), 'TRV-MUG-01', 5), 'TRV-MUG-01', 2);
        assert.equal(cart.lines[0]?.quantity, 2);
    });

    it('treats quantity 0 as a removal', () => {
        const cart = setQuantity(addItem(empty(), 'TRV-MUG-01', 5), 'TRV-MUG-01', 0);
        assert.equal(cart.lines.length, 0);
    });

    it('refuses to change a SKU that is not in the cart', () => {
        assert.throws(() => setQuantity(empty(), 'TRV-MUG-01', 1), (error: CartError) => error.code === 'not_in_cart');
        assert.throws(() => removeItem(empty(), 'TRV-MUG-01'), (error: CartError) => error.code === 'not_in_cart');
    });

    it('sums mixed lines', () => {
        const cart = addItem(addItem(empty(), 'ESP-CUP-01', 4), 'BEAN-ETH-1K', 1);
        assert.deepEqual(totals(cart), { itemCount: 5, lineCount: 2, subtotalCents: 4 * 1200 + 4200 });
    });

    it('refuses to check out an empty cart', () => {
        assert.throws(() => checkout(empty(), 'order_1'), (error: CartError) => error.code === 'cart_empty');
    });

    it('closes the cart on checkout', () => {
        const cart = checkout(addItem(empty(), 'TRV-MUG-01', 1), 'order_1', new Date('2026-07-29T10:00:00Z'));
        assert.equal(cart.status, 'checked_out');
        assert.equal(cart.orderId, 'order_1');
        assert.equal(cart.checkedOutAt, '2026-07-29T10:00:00.000Z');
    });

    it('freezes a checked-out cart', () => {
        const cart = checkout(addItem(empty(), 'TRV-MUG-01', 1), 'order_1');
        for (const mutate of [
            () => addItem(cart, 'ESP-CUP-01', 1),
            () => removeItem(cart, 'TRV-MUG-01'),
            () => setQuantity(cart, 'TRV-MUG-01', 2),
            () => checkout(cart, 'order_2')
        ]) {
            assert.throws(mutate, (error: CartError) => error.code === 'cart_closed');
        }
    });
});
