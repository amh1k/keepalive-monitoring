# The v2 API. Build context: the repo root.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
RUN npm ci --workspace @keepalive/api --include-workspace-root
COPY apps/api apps/api
# prisma generate never connects, but the config needs a DATABASE_URL.
RUN cd apps/api && DATABASE_URL=postgres://build@localhost/build npx prisma generate \
    && npx tsc -p tsconfig.build.json \
    && cd /app && npm prune --omit=dev --workspace @keepalive/api --include-workspace-root \
    && chown -R node:node /app
USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/src/index.js"]
