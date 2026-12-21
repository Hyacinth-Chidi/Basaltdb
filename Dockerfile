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
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/shared ./shared
COPY --from=build /app/web/dist ./web/dist
ENV BASALT_STATIC_DIR=/app/web/dist
RUN printf '#!/bin/sh\nexec node /app/server/dist/cli/index.js "$@"\n' > /usr/local/bin/basalt \
 && chmod +x /usr/local/bin/basalt
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/api/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","/app/server/dist/main.js"]
