# syntax=docker/dockerfile:1
# Helios Console: build the SPA, then run a dependency-free Node server.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.ts ./
COPY web ./web
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=8088 \
    STATIC_DIR=/app/dist/web
WORKDIR /app
# The server has zero runtime npm dependencies: only its own files and the built SPA.
COPY --chown=root:root package.json ./
COPY --chown=root:root server ./server
COPY --from=build --chown=root:root /app/dist/web ./dist/web
# Built-in unprivileged user (uid 1000) of the node image; files stay read-only for it.
USER node
EXPOSE 8088
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8088)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
