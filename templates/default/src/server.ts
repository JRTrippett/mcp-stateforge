import { randomBytes } from 'node:crypto';
import { McpServer, createMcpHandler, createRequestStateCodec, type McpHttpHandler } from '@modelcontextprotocol/server';

import { config } from './config.js';
import { getStateStore } from './state/index.js';
import { registerCartTools, type CheckoutState } from './tools/cart.js';

/**
 * The MCP server, built the 2026-07-28 way.
 *
 * There is no `initialize` handshake and no `Mcp-Session-Id`. `createMcpHandler`
 * runs the factory below once per HTTP request and keeps nothing between
 * requests, so this endpoint scales behind a plain round-robin load balancer
 * with no affinity and nothing shared.
 *
 * What that costs you: the factory must stay cheap. Anything expensive — the
 * StateStore's connection pool, the requestState codec — is created once at
 * module scope and closed over.
 */

/**
 * HMAC key for the multi-round-trip `requestState` used by `checkout`.
 *
 * `requestState` travels through the client and comes back attacker-controlled,
 * so it is signed. Every instance that might serve a later round of the same
 * flow needs the same key — which on more than one process means setting
 * STATEFORGE_REQUEST_STATE_KEY rather than relying on the fallback below.
 */
function resolveRequestStateKey(): Uint8Array | string {
    const configured = process.env.STATEFORGE_REQUEST_STATE_KEY;
    if (configured && configured.length >= 32) return configured;

    if (config.isProduction) {
        throw new Error(
            'STATEFORGE_REQUEST_STATE_KEY must be set to at least 32 characters in production. ' +
                'Without a shared key, a checkout confirmation started on one instance cannot be completed on another.'
        );
    }
    if (configured) {
        console.warn('[stateforge] STATEFORGE_REQUEST_STATE_KEY is shorter than 32 bytes; using a random key instead.');
    }
    return randomBytes(32);
}

const stateCodec = createRequestStateCodec<CheckoutState>({
    key: resolveRequestStateKey(),
    // Long enough for a human to read a total and click a button, short enough
    // that a stale confirmation cannot be replayed tomorrow.
    ttlSeconds: 600,
    // Bind the state to the method and the authenticated caller: a token minted
    // for one principal's checkout is rejected when echoed by another.
    bind: ctx => `${ctx.mcpReq.method} ${ctx.http?.authInfo?.clientId ?? ''}`
});

/**
 * Builds one server instance. Called once per request — register everything
 * here, never on a shared instance outside it.
 */
export async function createServer(): Promise<McpServer> {
    const store = await getStateStore();

    const server = new McpServer(
        { name: config.serverName, version: config.serverVersion },
        {
            // The seam runs `verify` before entering any handler that carries
            // state, so a tampered or expired token never reaches your code.
            requestState: { verify: stateCodec.verify }
        }
    );

    registerCartTools(server, { store, stateCodec });
    return server;
}

let handler: McpHttpHandler | undefined;

/** The web-standard `(Request) => Promise<Response>` handler, built once. */
export function getMcpHandler(): McpHttpHandler {
    handler ??= createMcpHandler(() => createServer(), {
        // Answer 2025-era clients from the same factory instead of rejecting
        // them. Drop to 'reject' once your clients have all moved on.
        legacy: 'stateless',
        onerror: error => console.error('[stateforge] handler error:', error)
    });
    return handler;
}

export async function closeMcpHandler(): Promise<void> {
    const pending = handler;
    handler = undefined;
    await pending?.close();
}
