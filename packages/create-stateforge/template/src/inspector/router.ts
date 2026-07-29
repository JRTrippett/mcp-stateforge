import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Router, type Response as ExpressResponse } from 'express';
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    PROTOCOL_VERSION_META_KEY
} from '@modelcontextprotocol/server';

import { config } from '../config.js';
import { getStateStore } from '../state/index.js';
import { getMcpHandler } from '../server.js';
import { handlePrefix } from '../state/handles.js';

/**
 * The StateForge Inspector: a local debugging surface for a stateless server.
 *
 * Because there is no session to attach a debugger to, the interesting state is
 * whatever sits in the StateStore. These routes expose it directly — read,
 * write, delete — plus a proxy that speaks MCP to the real handler so the tool
 * list and tool calls you see are the ones a client would get, not a mock.
 *
 * SECURITY: this router is unauthenticated by construction. It is mounted only
 * when `config.inspectorEnabled` is true, which defaults to off in production.
 * Never expose it on a public bind.
 */

const INDEX_PATH = fileURLToPath(new URL('./index.html', import.meta.url));

/** The protocol revision the inspector speaks when proxying. */
const PROTOCOL_VERSION = '{{mcpProtocolVersion}}';

export function createInspectorRouter(): Router {
    const router = Router();

    // ------------------------------------------------------------------ page

    router.get('/', async (_req, res) => {
        try {
            // Read per request so editing index.html shows up on refresh.
            res.type('html').send(await readFile(INDEX_PATH, 'utf8'));
        } catch (error) {
            res.status(500).type('text').send(`Inspector UI missing: ${describe(error)}`);
        }
    });

    // ------------------------------------------------------------------ meta

    router.get('/api/meta', async (_req, res) => {
        const store = await getStateStore();
        res.json({
            server: { name: config.serverName, version: config.serverVersion },
            protocolVersion: PROTOCOL_VERSION,
            store: store.kind,
            endpoint: '/mcp',
            stateTtlMs: config.stateTtlMs,
            nodeEnv: config.nodeEnv
        });
    });

    // ------------------------------------------------------------------- rpc

    /**
     * Proxies one JSON-RPC message to the MCP handler.
     *
     * Doing this server-side rather than letting the page POST /mcp directly
     * buys two things: the browser never has to parse an SSE response, and the
     * 2026-07-28 routing headers (`Mcp-Method`, `Mcp-Name`) get set correctly in
     * one place. Those headers are mandatory on Streamable HTTP now — gateways
     * route and rate-limit on them without parsing the body.
     */
    router.post('/api/rpc', async (req, res) => {
        const { method, params } = (req.body ?? {}) as { method?: unknown; params?: Record<string, unknown> };
        if (typeof method !== 'string' || method.length === 0) {
            return badRequest(res, 'Body must be {"method": "tools/list", "params"?: {...}}.');
        }

        const body = {
            jsonrpc: '2.0' as const,
            id: Date.now(),
            method,
            params: {
                ...params,
                // The 2026-07-28 envelope: every request is self-describing, so
                // the protocol version and client identity travel with it
                // instead of being negotiated once at connection time.
                _meta: {
                    [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
                    [CLIENT_INFO_META_KEY]: { name: 'stateforge-inspector', version: '1.0.0' },
                    // Declaring form elicitation is what lets the inspector see
                    // an `input_required` result instead of a capability error.
                    [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } },
                    ...(params?._meta as Record<string, unknown> | undefined)
                }
            }
        };

        const headers = new Headers({
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': PROTOCOL_VERSION,
            'mcp-method': method
        });
        // `Mcp-Name` carries the tool/prompt/resource name when the method has one.
        const name = (params as { name?: unknown } | undefined)?.name;
        if (typeof name === 'string') headers.set('mcp-name', name);

        try {
            const response = await getMcpHandler().fetch(
                new Request('http://127.0.0.1/mcp', { method: 'POST', headers, body: JSON.stringify(body) })
            );
            res.status(response.status).json(await decodeMcpResponse(response));
        } catch (error) {
            res.status(502).json({ error: describe(error) });
        }
    });

    // ----------------------------------------------------------------- state

    router.get('/api/state', async (req, res) => {
        const store = await getStateStore();
        const prefix = typeof req.query.prefix === 'string' ? req.query.prefix : undefined;
        const records = await store.list({ prefix, limit: 250 });

        res.json({
            store: store.kind,
            count: records.length,
            records: records.map(record => ({ ...record, prefix: handlePrefix(record.key) }))
        });
    });

    router.get('/api/state/:key', async (req, res) => {
        const store = await getStateStore();
        const record = await store.get(req.params.key);
        if (!record) return res.status(404).json({ error: `No state at "${req.params.key}".` });
        res.json(record);
    });

    /**
     * Overwrite a record outright. This is the point of the inspector: put the
     * server into a state that would take fifteen tool calls to reach, then run
     * the one tool you actually want to test.
     */
    router.put('/api/state/:key', async (req, res) => {
        const { value, ttlMs } = (req.body ?? {}) as { value?: unknown; ttlMs?: unknown };
        if (value === undefined) return badRequest(res, 'Body must be {"value": <json>, "ttlMs"?: number}.');
        if (ttlMs !== undefined && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs))) {
            return badRequest(res, '"ttlMs" must be a number when present.');
        }

        const store = await getStateStore();
        try {
            const record = await store.set(req.params.key, value, ttlMs === undefined ? {} : { ttlMs });
            res.json(record);
        } catch (error) {
            res.status(409).json({ error: describe(error) });
        }
    });

    router.delete('/api/state/:key', async (req, res) => {
        const store = await getStateStore();
        res.json({ deleted: await store.delete(req.params.key) });
    });

    router.post('/api/state/clear', async (_req, res) => {
        const store = await getStateStore();
        await store.clear();
        res.json({ cleared: true });
    });

    return router;
}

/**
 * Normalizes the two shapes a Streamable HTTP response can take. With
 * `responseMode: 'auto'` the handler answers with plain JSON unless a handler
 * emitted a notification mid-call, in which case it upgrades to SSE — so a
 * client that only handles one of them works right up until it does not.
 */
async function decodeMcpResponse(response: Response): Promise<unknown> {
    const contentType = response.headers.get('content-type') ?? '';
    const text = await response.text();

    if (!contentType.includes('text/event-stream')) {
        return text === '' ? null : JSON.parse(text);
    }

    // Take the last `data:` payload: earlier events are progress notifications.
    const payloads = text
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim())
        .filter(line => line.length > 0);

    const last = payloads.at(-1);
    return last === undefined ? null : JSON.parse(last);
}

function badRequest(res: ExpressResponse, message: string): ExpressResponse {
    return res.status(400).json({ error: message });
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
