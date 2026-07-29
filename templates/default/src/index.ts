import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';

import { config } from './config.js';
import { getMcpHandler, closeMcpHandler } from './server.js';
import { closeStateStore, getStateStore } from './state/index.js';
import { createInspectorRouter } from './inspector/router.js';

/**
 * Node entry point: one Express app serving the MCP endpoint and, in
 * development, the inspector.
 *
 * `api/mcp.ts` is the serverless equivalent — it skips Express entirely and
 * hands the platform `handler.fetch`, because the handler is already a
 * web-standard `(Request) => Promise<Response>`.
 */

const app = createMcpExpressApp({
    // Defaults to 127.0.0.1 with Host/Origin validation armed. Binding wider
    // turns that off, so name the hostnames you actually serve.
    host: config.host,
    ...(config.host === '0.0.0.0' && process.env.ALLOWED_HOSTS
        ? { allowedHosts: process.env.ALLOWED_HOSTS.split(',').map(host => host.trim()) }
        : {})
});

const node = toNodeHandler(getMcpHandler());

// One route answers every MCP request: no GET stream to manage, no DELETE to
// tear a session down. `req.body` is already parsed by createMcpExpressApp, and
// passing it through stops the adapter re-reading a consumed stream.
app.all('/mcp', (req, res) => void node(req, res, req.body));

app.get('/healthz', (_req, res) => {
    res.json({ ok: true, store: config.store, protocol: '{{mcpProtocolVersion}}' });
});

if (config.inspectorEnabled) {
    app.use('/inspector', createInspectorRouter());
} else {
    app.get('/inspector', (_req, res) => {
        res.status(404).type('text').send('Inspector disabled. Set STATEFORGE_INSPECTOR=true to enable it.');
    });
}

const server = app.listen(config.port, config.host, async () => {
    const store = await getStateStore();
    const base = `http://${config.host}:${config.port}`;

    console.log('');
    console.log(`  ${config.serverName} v${config.serverVersion}`);
    console.log(`  MCP        ${base}/mcp   (protocol {{mcpProtocolVersion}}, stateless)`);
    console.log(`  Store      ${store.kind}`);
    console.log(`  Inspector  ${config.inspectorEnabled ? `${base}/inspector` : 'disabled'}`);
    console.log('');

    if (config.inspectorEnabled && config.isProduction) {
        console.warn('  ⚠  The inspector is enabled in production. It exposes raw state and unauthenticated tool calls.');
        console.log('');
    }
});

/**
 * Graceful shutdown. Stop accepting connections, let in-flight tool calls
 * finish, then release the store's connections — in that order, or a request
 * mid-flight loses its store underneath it.
 */
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\n${signal} received, shutting down…`);

        server.close(async () => {
            await closeMcpHandler();
            await closeStateStore();
            process.exit(0);
        });

        // Do not hang forever on a stuck keep-alive connection.
        setTimeout(() => process.exit(1), 5000).unref();
    });
}
