import * as z from 'zod/v4';
import {
    acceptedContent,
    inputRequired,
    inputResponse,
    type CallToolResult,
    type InputRequiredResult,
    type McpServer,
    type RequestStateCodec,
    type ServerContext
} from '@modelcontextprotocol/server';

import { CATALOG, formatMoney } from '../domain/catalog.js';
import { CartError, addItem, checkout, createCart, removeItem, renderCart, setQuantity, totals, type Cart } from '../domain/cart.js';
import { InvalidHandleError, assertHandle, mintHandle, type StateStore } from '../state/index.js';
import { StateNotFoundError } from '../state/types.js';
import { toolError, toolText } from './shared.js';

/**
 * The explicit state handle pattern, end to end.
 *
 * `create_cart` mints `cart_<12 hex>` and returns it. Every other tool takes
 * that handle as its first argument. Nothing is remembered between calls except
 * what lives in the StateStore under that key, which is what lets any instance
 * behind a load balancer serve any request.
 *
 * Read the tools in order — they are deliberately repetitive so the shape is
 * obvious: validate the handle, load, apply a pure domain function, save.
 */

export const CART_PREFIX = 'cart';

/** Payload minted into `requestState` between the two rounds of `checkout`. */
export interface CheckoutState {
    cartId: string;
    /** What the user was shown when they confirmed. Re-checked before charging. */
    quotedSubtotalCents: number;
    /** Cart version at quote time; catches a concurrent edit between rounds. */
    quotedVersion: number;
}

export interface CartToolDeps {
    store: StateStore;
    stateCodec: RequestStateCodec<CheckoutState>;
    /** Injectable so tests get deterministic order ids. */
    newOrderId?: () => string;
}

const handleSchema = z
    .string()
    .describe('Cart handle returned by create_cart, e.g. "cart_a1b2c3d4e5f6". Not optional: tools never guess a cart.');

const skuSchema = z.string().describe('Product SKU from list_products, e.g. "TRV-MUG-01".');

const cartSummarySchema = z.object({
    cart: z.string(),
    status: z.enum(['open', 'checked_out']),
    lineCount: z.number().int(),
    itemCount: z.number().int(),
    subtotalCents: z.number().int(),
    currency: z.literal('USD')
});

export function registerCartTools(server: McpServer, deps: CartToolDeps): void {
    const { store, stateCodec } = deps;
    const newOrderId = deps.newOrderId ?? (() => mintHandle('order'));

    /**
     * Loads a cart by handle. Every failure mode — malformed handle, expired
     * TTL, unknown key — comes back as a message the model can act on rather
     * than an exception.
     */
    async function loadCart(handle: string): Promise<{ ok: true; cart: Cart; version: number } | { ok: false; result: CallToolResult }> {
        let key: string;
        try {
            key = assertHandle(handle, CART_PREFIX);
        } catch (error) {
            if (error instanceof InvalidHandleError) {
                return { ok: false, result: toolError(error.message, 'Call create_cart to get a fresh handle.') };
            }
            throw error;
        }

        const record = await store.get<Cart>(key);
        if (!record) {
            return {
                ok: false,
                result: toolError(
                    `Cart ${handle} does not exist or has expired.`,
                    'Carts expire after a period of inactivity. Call create_cart and re-add the items.'
                )
            };
        }
        return { ok: true, cart: record.value, version: record.version };
    }

    /** Maps a domain rule violation onto a readable tool error. */
    function domainError(error: unknown): CallToolResult {
        if (error instanceof CartError) return toolError(error.message);
        if (error instanceof StateNotFoundError) return toolError(error.message, 'Call create_cart to start over.');
        throw error;
    }

    function summary(cart: Cart): Record<string, unknown> {
        const { itemCount, lineCount, subtotalCents } = totals(cart);
        return { cart: cart.id, status: cart.status, lineCount, itemCount, subtotalCents, currency: cart.currency };
    }

    // ---------------------------------------------------------------- catalog

    server.registerTool(
        'list_products',
        {
            title: 'List products',
            description: 'List every product in the catalog with its SKU, price, and stock. Takes no cart handle.',
            outputSchema: z.object({
                products: z.array(
                    z.object({ sku: z.string(), name: z.string(), priceCents: z.number().int(), stock: z.number().int() })
                )
            }),
            annotations: { readOnlyHint: true, openWorldHint: false }
        },
        async () => {
            const text = CATALOG.map(
                product => `${product.sku.padEnd(12)} ${product.name} — ${formatMoney(product.priceCents)} (${product.stock} in stock)`
            ).join('\n');
            return toolText(text, { products: CATALOG.map(product => ({ ...product })) });
        }
    );

    // ------------------------------------------------------------ create_cart

    server.registerTool(
        'create_cart',
        {
            title: 'Create a cart',
            description:
                'Start a new shopping cart and return its handle. Every other cart tool requires that handle, ' +
                'so keep it for the rest of the conversation. Creating a second cart does not disturb the first.',
            outputSchema: cartSummarySchema,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
        },
        async () => {
            // The handle IS the store key. Minting it here is the only place a
            // cart identity is created.
            const handle = mintHandle(CART_PREFIX);
            const cart = createCart(handle);
            await store.set(handle, cart);

            return toolText(
                `Created cart ${handle}. Pass this handle to add_item, view_cart, and checkout.`,
                summary(cart)
            );
        }
    );

    // --------------------------------------------------------------- add_item

    server.registerTool(
        'add_item',
        {
            title: 'Add an item to a cart',
            description:
                'Add a quantity of one SKU to the cart identified by `cart`. Adding a SKU that is already in the ' +
                'cart increases its quantity rather than creating a second line.',
            inputSchema: z.object({
                cart: handleSchema,
                sku: skuSchema,
                quantity: z.number().int().min(1).max(99).default(1).describe('How many to add. Defaults to 1.')
            }),
            outputSchema: cartSummarySchema,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
        },
        async ({ cart: handle, sku, quantity }) => {
            const loaded = await loadCart(handle);
            if (!loaded.ok) return loaded.result;

            try {
                // `update` is read-modify-write under a lock (memory) or a CAS
                // loop (redis), so two concurrent add_item calls cannot lose one
                // another's line. The mutator must stay pure for that reason.
                const record = await store.update<Cart>(handle, current => addItem(current, sku, quantity));
                return toolText(renderCart(record.value), summary(record.value));
            } catch (error) {
                return domainError(error);
            }
        }
    );

    // ------------------------------------------------------- set_item_quantity

    server.registerTool(
        'set_item_quantity',
        {
            title: 'Set an item quantity',
            description: 'Set the absolute quantity of one SKU already in the cart. A quantity of 0 removes the line.',
            inputSchema: z.object({
                cart: handleSchema,
                sku: skuSchema,
                quantity: z.number().int().min(0).max(99).describe('The new absolute quantity. 0 removes the item.')
            }),
            outputSchema: cartSummarySchema,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
        },
        async ({ cart: handle, sku, quantity }) => {
            const loaded = await loadCart(handle);
            if (!loaded.ok) return loaded.result;

            try {
                const record = await store.update<Cart>(handle, current => setQuantity(current, sku, quantity));
                return toolText(renderCart(record.value), summary(record.value));
            } catch (error) {
                return domainError(error);
            }
        }
    );

    // ------------------------------------------------------------ remove_item

    server.registerTool(
        'remove_item',
        {
            title: 'Remove an item',
            description: 'Remove one SKU from the cart entirely, whatever its quantity.',
            inputSchema: z.object({ cart: handleSchema, sku: skuSchema }),
            outputSchema: cartSummarySchema,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
        },
        async ({ cart: handle, sku }) => {
            const loaded = await loadCart(handle);
            if (!loaded.ok) return loaded.result;

            try {
                const record = await store.update<Cart>(handle, current => removeItem(current, sku));
                return toolText(renderCart(record.value), summary(record.value));
            } catch (error) {
                return domainError(error);
            }
        }
    );

    // -------------------------------------------------------------- view_cart

    server.registerTool(
        'view_cart',
        {
            title: 'View a cart',
            description: 'Show the current contents and subtotal of one cart. Read-only.',
            inputSchema: z.object({ cart: handleSchema }),
            outputSchema: cartSummarySchema,
            annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
        },
        async ({ cart: handle }) => {
            const loaded = await loadCart(handle);
            if (!loaded.ok) return loaded.result;
            return toolText(renderCart(loaded.cart), summary(loaded.cart));
        }
    );

    // ----------------------------------------------------------- abandon_cart

    server.registerTool(
        'abandon_cart',
        {
            title: 'Abandon a cart',
            description: 'Delete a cart and its handle. The handle stops resolving immediately.',
            inputSchema: z.object({ cart: handleSchema }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
        },
        async ({ cart: handle }) => {
            const loaded = await loadCart(handle);
            if (!loaded.ok) return loaded.result;

            await store.delete(handle);
            return toolText(`Deleted cart ${handle}.`);
        }
    );

    // --------------------------------------------------------------- checkout

    const confirmationSchema = z.object({
        confirm: z.boolean().describe('Yes, place the order')
    });

    server.registerTool(
        'checkout',
        {
            title: 'Check out a cart',
            description:
                'Place the order for a cart. Asks the user to confirm the total before anything is charged, so ' +
                'this tool may need two round trips: the first returns an input request, the second completes.',
            inputSchema: z.object({ cart: handleSchema }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
        },
        async ({ cart: handle }, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> => {
            const loaded = await loadCart(handle);
            if (!loaded.ok) return loaded.result;

            const { cart, version } = loaded;
            if (cart.status === 'checked_out') {
                return toolText(`Cart ${handle} was already checked out as ${cart.orderId}.`);
            }
            if (cart.lines.length === 0) {
                return toolError(`Cart ${handle} is empty.`, 'Add something with add_item before checking out.');
            }

            const { subtotalCents, itemCount } = totals(cart);

            // ---- Round 2: the client retried with the user's answer attached.
            //
            // `requestState` was verified by the SDK before we were entered
            // (see `ServerOptions.requestState.verify` in server.ts), so the
            // payload below is server-minted and untampered.
            const quoted = ctx.mcpReq.requestState<CheckoutState>();
            if (quoted) {
                const view = inputResponse(ctx.mcpReq.inputResponses, 'confirm');
                if (view.kind === 'elicit' && view.action !== 'accept') {
                    return toolError(`Checkout ${view.action === 'decline' ? 'declined' : 'dismissed'}; nothing was charged.`);
                }

                const answer = acceptedContent(ctx.mcpReq.inputResponses, 'confirm', confirmationSchema);
                if (answer?.confirm !== true) {
                    return toolText('Confirmation box left unchecked — nothing was charged.');
                }

                // The confirmation was for a specific total. If the cart moved
                // in between, re-quote rather than charge a number the user
                // never saw. This is why `quotedVersion` is in the state at all.
                if (quoted.cartId !== handle) {
                    return toolError('Checkout confirmation did not match this cart. Start checkout again.');
                }
                if (quoted.quotedVersion !== version || quoted.quotedSubtotalCents !== subtotalCents) {
                    return toolError(
                        `Cart ${handle} changed after you confirmed ` +
                            `(${formatMoney(quoted.quotedSubtotalCents)} → ${formatMoney(subtotalCents)}).`,
                        'Nothing was charged. Call checkout again to confirm the new total.'
                    );
                }

                try {
                    const orderId = newOrderId();
                    const record = await store.update<Cart>(handle, current => checkout(current, orderId), {
                        // Keep the receipt around after the cart's own TTL would
                        // have expired, so a follow-up question can still resolve it.
                        ttlMs: 24 * 60 * 60 * 1000
                    });
                    return toolText(
                        `Order ${orderId} placed for ${formatMoney(subtotalCents)} (${itemCount} items).\n\n${renderCart(record.value)}`
                    );
                } catch (error) {
                    return domainError(error);
                }
            }

            // ---- Round 1: ask, and mint exactly what this round proved.
            //
            // Under the 2026-07-28 spec the server cannot push a question down
            // a held-open stream; it returns the request and the client retries
            // the whole call. The state below is the only memory that survives.
            return inputRequired({
                inputRequests: {
                    confirm: inputRequired.elicit({
                        message:
                            `Place this order?\n\n${renderCart(cart)}\n\n` +
                            `Total: ${formatMoney(subtotalCents)}`,
                        requestedSchema: confirmationSchema
                    })
                },
                requestState: await stateCodec.mint(
                    { cartId: handle, quotedSubtotalCents: subtotalCents, quotedVersion: version },
                    ctx
                )
            });
        }
    );
}
