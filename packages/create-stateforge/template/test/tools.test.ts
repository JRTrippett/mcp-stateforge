import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    McpServer,
    PROTOCOL_VERSION_META_KEY,
    createMcpHandler,
    createRequestStateCodec,
    type McpHttpHandler
} from '@modelcontextprotocol/server';

import { MemoryStateStore } from '../src/state/memory.js';
import { registerCartTools, type CheckoutState } from '../src/tools/cart.js';

/**
 * End-to-end over the real handler: JSON-RPC in, JSON-RPC out, no mocks.
 *
 * The requests below are shaped the way the 2026-07-28 spec says they must be —
 * `Mcp-Method` / `Mcp-Name` headers for gateway routing, and a self-describing
 * `_meta` envelope on every call instead of an `initialize` handshake.
 */

const PROTOCOL_VERSION = '{{mcpProtocolVersion}}';

let store: MemoryStateStore;
let handler: McpHttpHandler;
let nextId = 1;

before(() => {
    store = new MemoryStateStore({ sweepIntervalMs: 0 });

    const stateCodec = createRequestStateCodec<CheckoutState>({
        key: randomBytes(32),
        ttlSeconds: 60,
        bind: ctx => ctx.mcpReq.method
    });

    let orderCounter = 0;
    handler = createMcpHandler(
        () => {
            // A fresh instance per request: nothing survives on the server side
            // between calls, which is exactly what the tests below rely on.
            const server = new McpServer(
                { name: 'test-server', version: '0.0.0' },
                { requestState: { verify: stateCodec.verify } }
            );
            registerCartTools(server, { store, stateCodec, newOrderId: () => `order_test${++orderCounter}` });
            return server;
        },
        { onerror: () => {} }
    );
});

after(async () => {
    await handler.close();
    await store.close();
});

interface RpcResult {
    result?: Record<string, any>;
    error?: { code: number; message: string };
}

async function rpc(method: string, params: Record<string, unknown> = {}): Promise<RpcResult> {
    const headers = new Headers({
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        'mcp-method': method
    });
    if (typeof params.name === 'string') headers.set('mcp-name', params.name);

    const response = await handler.fetch(
        new Request('http://127.0.0.1/mcp', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: nextId++,
                method,
                params: {
                    ...params,
                    _meta: {
                        [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
                        [CLIENT_INFO_META_KEY]: { name: 'stateforge-tests', version: '1.0.0' },
                        [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } },
                        ...(params._meta as Record<string, unknown> | undefined)
                    }
                }
            })
        })
    );

    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';

    if (!contentType.includes('text/event-stream')) return JSON.parse(text) as RpcResult;

    const last = text
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim())
        .at(-1);
    return JSON.parse(last ?? 'null') as RpcResult;
}

const call = (name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    rpc('tools/call', { name, arguments: args, ...extra });

const textOf = (result: RpcResult): string =>
    (result.result?.content ?? []).map((block: { text?: string }) => block.text ?? '').join('\n');

describe('cart tools over the stateless handler', () => {
    it('advertises its tools without a handshake', async () => {
        const response = await rpc('tools/list');
        const names = (response.result?.tools ?? []).map((tool: { name: string }) => tool.name);

        assert.ok(names.includes('create_cart'));
        assert.ok(names.includes('checkout'));
        // Every mutating tool takes an explicit handle. If one of these stopped
        // requiring `cart`, it would be reaching for hidden state.
        for (const tool of response.result?.tools ?? []) {
            if (['list_products', 'create_cart'].includes(tool.name)) continue;
            assert.deepEqual(tool.inputSchema?.required?.includes('cart'), true, `${tool.name} must require a cart handle`);
        }
    });

    it('mints a handle and threads it across separate requests', async () => {
        const created = await call('create_cart');
        const handle = created.result?.structuredContent?.cart as string;
        assert.match(handle, /^cart_[0-9a-f]{12}$/);

        // Three independent HTTP requests, three fresh server instances. The
        // only thing connecting them is the handle.
        await call('add_item', { cart: handle, sku: 'TRV-MUG-01', quantity: 2 });
        await call('add_item', { cart: handle, sku: 'ESP-CUP-01', quantity: 1 });

        const view = await call('view_cart', { cart: handle });
        assert.equal(view.result?.structuredContent?.itemCount, 3);
        assert.equal(view.result?.structuredContent?.subtotalCents, 2 * 2400 + 1200);
    });

    it('keeps two carts independent', async () => {
        const a = (await call('create_cart')).result?.structuredContent?.cart as string;
        const b = (await call('create_cart')).result?.structuredContent?.cart as string;

        await call('add_item', { cart: a, sku: 'TRV-MUG-01', quantity: 1 });

        assert.equal((await call('view_cart', { cart: a })).result?.structuredContent?.itemCount, 1);
        assert.equal((await call('view_cart', { cart: b })).result?.structuredContent?.itemCount, 0);
    });

    it('returns a readable error for a malformed handle', async () => {
        const response = await call('view_cart', { cart: 'cart_../../etc/passwd' });
        assert.equal(response.result?.isError, true);
        assert.match(textOf(response), /not a valid cart handle/i);
    });

    it('returns a readable error for an unknown handle', async () => {
        const response = await call('view_cart', { cart: 'cart_ffffffffffff' });
        assert.equal(response.result?.isError, true);
        assert.match(textOf(response), /does not exist or has expired/i);
    });

    it('rejects bad arguments before the handler runs', async () => {
        const handle = (await call('create_cart')).result?.structuredContent?.cart as string;
        const response = await call('add_item', { cart: handle, sku: 'TRV-MUG-01', quantity: 0 });

        assert.equal(response.result?.isError, true);
        assert.match(textOf(response), /validation/i);
    });

    it('surfaces a domain rule as an isError result, not a crash', async () => {
        const handle = (await call('create_cart')).result?.structuredContent?.cart as string;
        const response = await call('add_item', { cart: handle, sku: 'NOT-A-SKU', quantity: 1 });

        assert.equal(response.result?.isError, true);
        assert.match(textOf(response), /No product with SKU/);
    });

    it('asks for confirmation, then completes on the retry', async () => {
        const handle = (await call('create_cart')).result?.structuredContent?.cart as string;
        await call('add_item', { cart: handle, sku: 'TRV-MUG-01', quantity: 1 });

        // Round one: the server cannot push a question, so it returns one.
        const asked = await call('checkout', { cart: handle });
        assert.equal(asked.result?.resultType, 'input_required');
        assert.ok(asked.result?.requestState, 'the server must carry its own state across the round trip');
        assert.match(JSON.stringify(asked.result?.inputRequests), /Place this order/);

        // Round two: same call, with the answer and the echoed state attached.
        const done = await call(
            'checkout',
            { cart: handle },
            {
                inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
                requestState: asked.result?.requestState
            }
        );

        assert.notEqual(done.result?.isError, true);
        assert.match(textOf(done), /Order order_test\d+ placed for \$24\.00/);
    });

    it('charges nothing when the user declines', async () => {
        const handle = (await call('create_cart')).result?.structuredContent?.cart as string;
        await call('add_item', { cart: handle, sku: 'TRV-MUG-01', quantity: 1 });

        const asked = await call('checkout', { cart: handle });
        const declined = await call(
            'checkout',
            { cart: handle },
            { inputResponses: { confirm: { action: 'decline' } }, requestState: asked.result?.requestState }
        );

        assert.equal(declined.result?.isError, true);
        assert.match(textOf(declined), /declined/i);
        assert.equal((await call('view_cart', { cart: handle })).result?.structuredContent?.status, 'open');
    });

    it('refuses to charge a total the user never saw', async () => {
        const handle = (await call('create_cart')).result?.structuredContent?.cart as string;
        await call('add_item', { cart: handle, sku: 'TRV-MUG-01', quantity: 1 });

        const asked = await call('checkout', { cart: handle });
        // The cart moves between the question and the answer.
        await call('add_item', { cart: handle, sku: 'GRIND-HND-01', quantity: 1 });

        const stale = await call(
            'checkout',
            { cart: handle },
            {
                inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
                requestState: asked.result?.requestState
            }
        );

        assert.equal(stale.result?.isError, true);
        assert.match(textOf(stale), /changed after you confirmed/);
        assert.equal((await call('view_cart', { cart: handle })).result?.structuredContent?.status, 'open');
    });

    it('rejects a forged requestState', async () => {
        const handle = (await call('create_cart')).result?.structuredContent?.cart as string;
        await call('add_item', { cart: handle, sku: 'TRV-MUG-01', quantity: 1 });

        const forged = await call(
            'checkout',
            { cart: handle },
            {
                inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
                requestState: 'v1.eyJwIjp7ImNhcnRJZCI6ImNhcnRfMSJ9fQ.notavalidmac'
            }
        );

        // The SDK's verify hook rejects it before the handler is ever entered.
        assert.equal(forged.error?.code, -32602);
    });

    it('will not check out an empty cart', async () => {
        const handle = (await call('create_cart')).result?.structuredContent?.cart as string;
        const response = await call('checkout', { cart: handle });

        assert.equal(response.result?.isError, true);
        assert.match(textOf(response), /is empty/);
    });

    it('makes a handle stop resolving after abandon_cart', async () => {
        const handle = (await call('create_cart')).result?.structuredContent?.cart as string;
        await call('abandon_cart', { cart: handle });

        assert.equal((await call('view_cart', { cart: handle })).result?.isError, true);
    });
});
