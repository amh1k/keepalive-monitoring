# The v2 API, and the notifier with its own command. Build context: the repo root.
# The dev dependencies and the npm cache stay in the first two stages.
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
RUN npm ci --workspace @keepalive/api
COPY apps/api apps/api
# prisma generate never connects, but the config needs a DATABASE_URL.
RUN cd apps/api && DATABASE_URL=postgres://build@localhost/build npx prisma generate \
    && npx tsc -p tsconfig.build.json

# What runs in production. npm counts the Prisma CLI and TypeScript as optional peers of @prisma/client,
# so --omit=dev alone keeps them; the generated client needs neither.
FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
RUN npm ci --workspace @keepalive/api --omit=dev --omit=optional --omit=peer

FROM node:24-slim
WORKDIR /app
# node_modules and the package.json files (Node needs apps/api's "type": "module").
COPY --from=deps /app ./
COPY apps/api/assets apps/api/assets
COPY --from=build /app/apps/api/dist apps/api/dist
USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/src/index.js"]
