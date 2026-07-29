import { findProduct, formatMoney, type Product } from './catalog.js';

/**
 * Cart domain logic — pure functions over plain data, no I/O.
 *
 * Keeping this layer free of both the store and the MCP SDK is what makes the
 * example testable in isolation: `test/cart.test.ts` exercises every rule here
 * without starting a server.
 */

export interface CartLine {
    sku: string;
    name: string;
    unitPriceCents: number;
    quantity: number;
}

export interface Cart {
    /** Mirrors the handle so a record dumped from the store is self-describing. */
    id: string;
    lines: CartLine[];
    currency: 'USD';
    status: 'open' | 'checked_out';
    /** ISO timestamp; set by `checkout`. */
    checkedOutAt: string | null;
    /** Present after checkout so the tool result is reproducible. */
    orderId: string | null;
}

export const MAX_LINES = 20;
export const MAX_QUANTITY_PER_LINE = 99;

export class CartError extends Error {
    constructor(
        message: string,
        readonly code: 'unknown_sku' | 'out_of_stock' | 'not_in_cart' | 'cart_closed' | 'cart_empty' | 'too_many_lines' | 'bad_quantity'
    ) {
        super(message);
        this.name = 'CartError';
    }
}

export function createCart(id: string): Cart {
    return { id, lines: [], currency: 'USD', status: 'open', checkedOutAt: null, orderId: null };
}

function assertOpen(cart: Cart): void {
    if (cart.status !== 'open') {
        throw new CartError(`Cart ${cart.id} was already checked out and can no longer be modified.`, 'cart_closed');
    }
}

function requireProduct(sku: string): Product {
    const product = findProduct(sku);
    if (!product) {
        throw new CartError(`No product with SKU "${sku}". Call list_products to see what is available.`, 'unknown_sku');
    }
    return product;
}

/**
 * Adds to an existing line rather than creating a duplicate — the model will
 * frequently call `add_item` twice for the same SKU and expect quantity 2.
 * Returns a new cart; the input is never mutated.
 */
export function addItem(cart: Cart, sku: string, quantity: number): Cart {
    assertOpen(cart);
    if (!Number.isInteger(quantity) || quantity < 1) {
        throw new CartError(`Quantity must be a positive whole number, got ${quantity}.`, 'bad_quantity');
    }

    const product = requireProduct(sku);
    const existing = cart.lines.find(line => line.sku === product.sku);
    const nextQuantity = (existing?.quantity ?? 0) + quantity;

    if (nextQuantity > MAX_QUANTITY_PER_LINE) {
        throw new CartError(`At most ${MAX_QUANTITY_PER_LINE} of any one item per cart.`, 'bad_quantity');
    }
    if (nextQuantity > product.stock) {
        throw new CartError(
            `Only ${product.stock} of ${product.name} in stock; the cart would hold ${nextQuantity}.`,
            'out_of_stock'
        );
    }
    if (!existing && cart.lines.length >= MAX_LINES) {
        throw new CartError(`A cart holds at most ${MAX_LINES} distinct items.`, 'too_many_lines');
    }

    const lines = existing
        ? cart.lines.map(line => (line.sku === product.sku ? { ...line, quantity: nextQuantity } : line))
        : [
              ...cart.lines,
              { sku: product.sku, name: product.name, unitPriceCents: product.priceCents, quantity }
          ];

    return { ...cart, lines };
}

/** Sets an absolute quantity. Quantity 0 removes the line. */
export function setQuantity(cart: Cart, sku: string, quantity: number): Cart {
    assertOpen(cart);
    if (!Number.isInteger(quantity) || quantity < 0) {
        throw new CartError(`Quantity must be zero or a positive whole number, got ${quantity}.`, 'bad_quantity');
    }
    if (quantity === 0) return removeItem(cart, sku);

    const product = requireProduct(sku);
    if (!cart.lines.some(line => line.sku === product.sku)) {
        throw new CartError(`${product.name} is not in cart ${cart.id}.`, 'not_in_cart');
    }
    if (quantity > MAX_QUANTITY_PER_LINE) {
        throw new CartError(`At most ${MAX_QUANTITY_PER_LINE} of any one item per cart.`, 'bad_quantity');
    }
    if (quantity > product.stock) {
        throw new CartError(`Only ${product.stock} of ${product.name} in stock.`, 'out_of_stock');
    }

    return { ...cart, lines: cart.lines.map(line => (line.sku === product.sku ? { ...line, quantity } : line)) };
}

export function removeItem(cart: Cart, sku: string): Cart {
    assertOpen(cart);
    const product = requireProduct(sku);
    if (!cart.lines.some(line => line.sku === product.sku)) {
        throw new CartError(`${product.name} is not in cart ${cart.id}.`, 'not_in_cart');
    }
    return { ...cart, lines: cart.lines.filter(line => line.sku !== product.sku) };
}

export function checkout(cart: Cart, orderId: string, now = new Date()): Cart {
    assertOpen(cart);
    if (cart.lines.length === 0) {
        throw new CartError(`Cart ${cart.id} is empty; add something before checking out.`, 'cart_empty');
    }
    return { ...cart, status: 'checked_out', checkedOutAt: now.toISOString(), orderId };
}

export interface CartTotals {
    itemCount: number;
    lineCount: number;
    subtotalCents: number;
}

export function totals(cart: Cart): CartTotals {
    return {
        itemCount: cart.lines.reduce((sum, line) => sum + line.quantity, 0),
        lineCount: cart.lines.length,
        subtotalCents: cart.lines.reduce((sum, line) => sum + line.unitPriceCents * line.quantity, 0)
    };
}

/** The human-readable rendering that goes in a tool result's `content`. */
export function renderCart(cart: Cart): string {
    const { itemCount, subtotalCents } = totals(cart);
    if (cart.lines.length === 0) {
        return `Cart ${cart.id} is empty.`;
    }

    const rows = cart.lines.map(
        line =>
            `  ${String(line.quantity).padStart(2)} x ${line.name} (${line.sku}) ` +
            `— ${formatMoney(line.unitPriceCents * line.quantity)}`
    );

    const status = cart.status === 'checked_out' ? ` [checked out as ${cart.orderId}]` : '';
    return [`Cart ${cart.id}${status}`, ...rows, `  Subtotal (${itemCount} items): ${formatMoney(subtotalCents)}`].join('\n');
}
