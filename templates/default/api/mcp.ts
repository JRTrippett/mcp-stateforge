import { getMcpHandler } from '../src/server.js';

/**
 * Serverless entry point (Vercel).
 *
 * This file is four lines of real code, and that is the headline feature of the
 * 2026-07-28 stateless core. There is no session to pin, no sticky routing, no
 * warm instance to keep alive: `handler.fetch` is a web-standard
 * `(Request) => Promise<Response>`, which is exactly what the platform wants.
 *
 * The one thing that does NOT come for free: state. Each invocation may be a
 * different process, so `STATEFORGE_STORE=memory` will appear to work in
 * testing and then lose carts under load. Set STATEFORGE_STORE=redis and
 * REDIS_URL before deploying, and set STATEFORGE_REQUEST_STATE_KEY so a
 * checkout confirmation started on one instance can be finished on another.
 */
export const config = { runtime: 'nodejs' };

export default async function handler(request: Request): Promise<Response> {
    return getMcpHandler().fetch(request);
}
