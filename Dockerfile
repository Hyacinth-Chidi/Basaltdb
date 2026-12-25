# syntax=docker/dockerfile:1
FROM node:26.15-bookworm-slim AS build
WORKDIR /app
COPY . .
# argon2 ships a prebuilt linux-x64 (glibc) binary; npm 11 gates install scripts, so nothing is compiled here.
RUN npm ci \
 && npm run build \
 && npm prune --omit=dev

FROM node:26.15-bookworm-slim
ENV NODE_ENV=production
# pg_dump and pg_restore for backups: the newest client (server/test/compose.test.ts keeps it at the newest version
# Compose runs), and the 16 one for servers up to 16 that the owner connects: newer pg_restores send them a setting they
# refuse (server/src/backups/pg-tools.ts, usesOldClient). The PGDG key comes over HTTPS; apt then checks every package list
# against it, so the repository itself can be plain http like Debian's own, and no download tools are installed.
ADD --chmod=644 https://www.postgresql.org/media/keys/ACCC4CF8.asc /usr/share/keyrings/apt.postgresql.org.asc
RUN echo 'deb [signed-by=/usr/share/keyrings/apt.postgresql.org.asc] http://apt.postgresql.org/pub/repos/apt bookworm-pgdg main' \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-19 postgresql-client-16 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/shared ./shared
COPY --from=build /app/web/dist ./web/dist
ENV BASALT_STATIC_DIR=/app/web/dist
# Straight to the 19 tools, whatever else is installed.
ENV PATH=/usr/lib/postgresql/19/bin:$PATH BASALT_OLD_PG_TOOLS_DIR=/usr/lib/postgresql/16/bin
RUN printf '#!/bin/sh\nexec node /app/server/dist/cli/index.js "$@"\n' > /usr/local/bin/basalt \
 && chmod +x /usr/local/bin/basalt \
 && mkdir -p /var/lib/basalt/backups \
 && chown node:node /var/lib/basalt/backups \
 && chmod 700 /var/lib/basalt/backups
# A new `backups` volume copies this folder's owner and mode, so it starts writable by the app and by no one else.
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/api/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","/app/server/dist/main.js"]
