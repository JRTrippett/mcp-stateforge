# {{projectName}}

A stateless MCP server built on the **{{mcpProtocolVersion}}** specification, scaffolded by [MCP StateForge](https://github.com/JRTrippett/mcp-stateforge).

It ships a working multi-turn example (a shopping cart), a pluggable `StateStore`, a visual inspector for debugging, and deploy configs for Vercel and Docker.

```bash
cp .env.example .env
npm install
npm run dev
```

- MCP endpoint: `http://127.0.0.1:3000/mcp`
- Inspector: `http://127.0.0.1:3000/inspector`

---

## The thing this project is actually about

The {{mcpProtocolVersion}} revision removed protocol-level sessions. There is no `initialize` handshake and no `Mcp-Session-Id`. Every request carries its own protocol version, client identity, and capabilities in `_meta`, which means any request can land on any instance behind a plain round-robin load balancer.

That is excellent for scaling and awkward for anything multi-turn. A shopping cart is inherently stateful; the protocol underneath it no longer is.

The answer the spec gives is the **explicit state handle**:

> Dropping the protocol-level session doesn't force your application to be stateless. If your server needs to carry state across calls, mint an explicit handle from a tool and have the model pass it back as an argument. We found this works better than session state hidden in the transport — the model can see the handle and thread it between tools.

In practice:

```
create_cart()                                    → "cart_7f3a9c2e5b1d"
add_item(cart="cart_7f3a9c2e5b1d", sku="TRV-MUG-01", quantity=2)
view_cart(cart="cart_7f3a9c2e5b1d")
checkout(cart="cart_7f3a9c2e5b1d")
```

Four HTTP requests. Four freshly constructed server instances. The only thread between them is a twelve-character string the model can see.

### Why a visible handle beats a hidden session

**The model can hold more than one.** Two carts at once is two handles, not a protocol problem. Sessions make concurrent contexts something you have to design around.

**It shows up in the transcript.** When a call fails you can read the handle, paste it into the inspector, and look at the exact state that caused it. Session state hidden in the transport is invisible at the point where you need it.

**Scope is explicit.** A tool that was not given a handle cannot touch that cart. There is no ambient "current cart" for a tool to reach for by accident.

**Any instance serves any request.** No sticky routing, no session affinity, no shared session table. Restarting a server drops nothing but the store's contents.

**Expiry is a data question, not a connection question.** A handle stops resolving when its TTL passes, whether the client is still connected or not.

The cost is that handles are now part of your tool contract, so their errors matter. This project treats "expired", "malformed", and "unknown" as three separate messages, each one telling the model what to do next.

---

## Layout

```
src/
  config.ts             Environment, read once
  server.ts             McpServer factory + createMcpHandler
  index.ts              Express host (dev and container)
  state/
    types.ts            The StateStore interface
    handles.ts          Minting and validating handles
    memory.ts           In-memory store — local development
    redis.ts            Redis store — production and serverless
    index.ts            Picks a store from STATEFORGE_STORE
  domain/
    catalog.ts          Fixed product list
    cart.ts             Pure cart logic, no I/O
  tools/
    cart.ts             The MCP tools — the interesting file
  inspector/
    router.ts           Debug REST API
    index.html          The inspector UI, one file, no build
api/mcp.ts              Vercel serverless entry
test/                   Domain, store, and end-to-end tool tests
```

`domain/` knows nothing about MCP or the store, which is why `test/cart.test.ts` runs without starting anything.

---

## The StateStore

```ts
interface StateStore {
    get<T>(key: string): Promise<StateRecord<T> | null>;
    set<T>(key: string, value: T, options?: WriteOptions): Promise<StateRecord<T>>;
    update<T>(key: string, mutate: (current: T) => T, options?: WriteOptions): Promise<StateRecord<T>>;
    delete(key: string): Promise<boolean>;
    list(options?: ListOptions): Promise<StateRecord<unknown>[]>;
    clear(): Promise<void>;
    close(): Promise<void>;
}
```

Deliberately small, because everything in it has to be implementable on Redis, DynamoDB, Cloudflare KV, or Postgres without heroics.

`update` is the one to reach for. It is read-modify-write under a per-key lock in `MemoryStateStore` and a Lua compare-and-swap loop in `RedisStateStore`, so two concurrent `add_item` calls on the same cart cannot lose one another's line. The mutator you pass must be pure — under contention it may run more than once.

Records carry `version`, `createdAt`, `updatedAt`, and `expiresAt`. Pass `ifVersion` to `set` for optimistic concurrency.

### Choosing a backend

| | `memory` | `redis` |
| --- | --- | --- |
| Setup | none | `REDIS_URL` + `npm install ioredis` |
| Survives restart | no | yes |
| Works across instances | **no** | yes |
| Serverless | **no** | yes |

`memory` is correct on one process and quietly wrong on more than one, which is the failure mode that looks fine in testing and loses carts under load. Switch with one environment variable:

```bash
STATEFORGE_STORE=redis
REDIS_URL=redis://127.0.0.1:6379
```

### Adding a backend

Implement the interface, add a `case` to `createStateStore()` in `src/state/index.ts`. Nothing else in the project knows which backend is in play.

---

## The inspector

`npm run dev`, then open `http://127.0.0.1:3000/inspector`.

Three panels:

- **Tools** — a live `tools/list` against the real handler. Not a mock; this is what a client sees.
- **Call** — a form generated from each tool's advertised JSON Schema, with the result rendered underneath. `input_required` results (see below) get an inline form so you can answer and retry the call the way a real host would.
- **State store** — every live record with its version, age, and expiry. Records are editable JSON: put the server into a state that would take fifteen tool calls to reach, then run the one tool you want to test. **Copy key** fills the handle straight into the tool form.

The inspector is unauthenticated by construction. It defaults to on in development and off when `NODE_ENV=production`; `STATEFORGE_INSPECTOR` overrides either way. Never expose it on a public bind.

---

## Multi-round-trip: asking the user something

`checkout` needs a confirmation before it charges anything. Under {{mcpProtocolVersion}} a server cannot push a question down a held-open stream, so it returns one instead — **Multi Round-Trip Requests**:

1. The handler returns `resultType: "input_required"` with the question and an opaque `requestState`.
2. The client asks the user and **retries the same call**, with the answer in `inputResponses` and `requestState` echoed back byte-for-byte.
3. The handler runs again from the top and finishes.

The handler is written once and re-derives its position on every entry — read what already arrived, request only what is still missing. Nothing else survives between rounds.

`requestState` round-trips through the client, so it comes back attacker-controlled. It is HMAC-signed with `createRequestStateCodec` and verified before your handler is entered. Two consequences worth internalizing:

- **Mint only what the round already proved.** The state here carries the total the user was shown and the cart version at that moment. If the cart moved between the question and the answer, `checkout` re-quotes instead of charging a number the user never saw.
- **Every instance needs the same key.** Set `STATEFORGE_REQUEST_STATE_KEY` (32+ characters) or a confirmation started on one instance cannot be completed on another. Required in production; the dev fallback is a per-process random key.

---

## Deploying

### Vercel

```bash
npx vercel
```

`api/mcp.ts` is four lines: hand the platform `handler.fetch`, which is already a web-standard `(Request) => Promise<Response>`. `vercel.json` rewrites `/mcp` to it.

Set these before you take traffic:

```
STATEFORGE_STORE=redis
REDIS_URL=...
STATEFORGE_REQUEST_STATE_KEY=...   # 32+ chars, same on every instance
```

Leaving the store on `memory` will appear to work and then lose carts, because each invocation may be a different process.

### Docker

```bash
docker build -t {{projectName}} .
docker run -p 3000:3000 \
  -e HOST=0.0.0.0 \
  -e ALLOWED_HOSTS=localhost \
  -e STATEFORGE_STORE=redis \
  -e REDIS_URL=redis://host.docker.internal:6379 \
  -e STATEFORGE_REQUEST_STATE_KEY=$(openssl rand -hex 32) \
  {{projectName}}
```

Multi-stage build, non-root user, healthcheck on `/healthz`, and `CMD ["node", "dist/index.js"]` so PID 1 receives `SIGTERM` and the graceful shutdown in `src/index.ts` actually runs.

`HOST=0.0.0.0` is required inside a container, and it turns off the localhost Host-header check — name your hostnames in `ALLOWED_HOSTS` or you lose DNS-rebinding protection.

---

## Testing

```bash
npm test
```

Three layers:

- `test/cart.test.ts` — domain rules, no I/O.
- `test/state.test.ts` — TTL, versioning, concurrent-update safety, handle validation (including the `cart_../../etc/passwd` case).
- `test/tools.test.ts` — real JSON-RPC through the real handler, including both rounds of the checkout confirmation and a forged `requestState`.

---

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `3000` | |
| `HOST` | `127.0.0.1` | `0.0.0.0` in containers; set `ALLOWED_HOSTS` too |
| `ALLOWED_HOSTS` | — | Comma-separated, needed when `HOST=0.0.0.0` |
| `MCP_SERVER_NAME` | `{{projectName}}` | Advertised to clients |
| `STATEFORGE_STORE` | `memory` | `memory` or `redis` |
| `REDIS_URL` | `redis://127.0.0.1:6379` | |
| `REDIS_KEY_PREFIX` | `stateforge:` | Namespace for a shared Redis |
| `STATEFORGE_STATE_TTL_MS` | `3600000` | How long a handle resolves |
| `STATEFORGE_REQUEST_STATE_KEY` | random per process | 32+ chars, required in production |
| `STATEFORGE_INSPECTOR` | on unless production | Debug UI at `/inspector` |

---

## Making it yours

1. Replace `src/domain/` with your own data and rules. Keep it free of I/O and the SDK.
2. Rewrite `src/tools/cart.ts`. Follow the same shape: validate the handle, load, apply a pure function, save. Use your own prefix in `mintHandle('...')`.
3. Point `createStateStore()` at your real backend.
4. Delete `list_products` — it is only there so the example has something to sell.

A few things worth keeping:

- Failures come back as `isError: true` results, not thrown exceptions. The model can read a result and correct itself; a protocol error it cannot.
- `assertHandle` runs before a handle is ever used as a store key. Skipping it is how `cart_../../secrets` becomes a real bug.
- The server factory runs once per request. Register tools inside it; put connection pools at module scope.

---

## Reference

- [The {{mcpProtocolVersion}} specification](https://modelcontextprotocol.io/specification/{{mcpProtocolVersion}})
- [Release notes](https://blog.modelcontextprotocol.io/posts/{{mcpProtocolVersion}}/)
- [TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/)

Generated by StateForge v{{stateforgeVersion}}. MIT licensed.
