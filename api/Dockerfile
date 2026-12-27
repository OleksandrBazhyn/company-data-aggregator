# The major of .nvmrc.
ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS base
WORKDIR /app
# The schema engine of Prisma needs openssl; tini passes signals on to node.
RUN apk add --no-cache openssl tini

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM base AS dependencies
COPY package.json package-lock.json ./
# Keeps the Prisma CLI, which applies the migrations: the lock file holds it as a
# peer of @prisma/client, not only as a development dependency.
RUN npm ci --omit=dev && npm cache clean --force

FROM base
ENV NODE_ENV=production CHECKPOINT_DISABLE=1
COPY --from=dependencies /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json prisma.config.ts ./
COPY prisma prisma
USER node
EXPOSE 3000
# `live` does not touch the database, so a check does not keep it awake (D-19).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s CMD \
  node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
# -g: a stop during the migrations reaches them too, not only the shell.
ENTRYPOINT ["/sbin/tini", "-g", "--"]
# MIGRATE_DATABASE_URL: a direct connection, where DATABASE_URL goes through a pooler.
CMD ["sh", "-c", "DATABASE_URL=\"${MIGRATE_DATABASE_URL:-$DATABASE_URL}\" node_modules/.bin/prisma migrate deploy && exec node dist/main.js"]
