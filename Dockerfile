# syntax=docker/dockerfile:1
# AS GROUP Management System — production image (web + worker use the same image).
# NOTE: written and reviewed, but this build environment had no Docker daemon, so the image itself has NOT been built here.
# The same file layout was verified with a production-only `npm ci --omit=dev` + `next start` + `worker --once` (see docs/TEST_REPORT.md).

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim AS runtime
# pg_dump / pg_restore 16 for the encrypted backups. Debian bookworm only ships version 15, and pg_dump must not be older than the
# server, so the official PostgreSQL (PGDG) repository is used. Keep this major version equal to the database image in docker-compose.yml.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-16 \
 && apt-get purge -y --auto-remove curl gnupg \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    STORAGE_DIR=/data/files \
    BACKUP_DIR=/data/backups
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
# sources are needed at run time by the worker and the admin / backup / restore commands (run with tsx)
COPY package.json package-lock.json tsconfig.json next.config.ts ./
COPY public ./public
COPY assets ./assets
COPY migrations ./migrations
COPY scripts ./scripts
COPY src ./src
RUN mkdir -p /data/files /data/backups && chown -R node:node /data /app/.next
USER node
EXPOSE 3000
VOLUME ["/data/files", "/data/backups"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npm", "run", "start"]
