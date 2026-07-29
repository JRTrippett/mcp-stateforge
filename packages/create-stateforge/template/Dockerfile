# syntax=docker/dockerfile:1

# ---- build -------------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app

# Copy manifests first so a dependency-free code change reuses the install layer.
COPY package.json package-lock.json* ./
RUN npm ci --include=dev || npm install --include=dev

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY api ./api
COPY scripts ./scripts
RUN npm run build

# Re-resolve without devDependencies for the runtime image.
RUN npm prune --omit=dev

# ---- runtime -----------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    # A container that binds to loopback is unreachable from outside it.
    HOST=0.0.0.0 \
    # Off by default in production; the image should not ship a debug console.
    STATEFORGE_INSPECTOR=false

# Run unprivileged. node:alpine ships a `node` user for exactly this.
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# `node dist/index.js` directly, not through npm: PID 1 should be the process
# that receives SIGTERM, so the graceful shutdown in src/index.ts actually runs.
CMD ["node", "dist/index.js"]
