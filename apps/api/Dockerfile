# Image of the API: dashboard REST, /mcp, events and jobs.
# The build context is the repository root, because it uses the workspace packages:
#   docker build -f apps/api/Dockerfile .
#
# Node runs the TypeScript sources through tsx, there is no build step.
FROM node:22-slim

RUN npm install -g pnpm@10.28.2
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@pera/api..."

ENV NODE_ENV=production \
    PORT=3000
USER node
WORKDIR /app/apps/api
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Run one instance only: locks, signing sessions and event tickets live in its memory.
# Without DATABASE_URL the API would keep its data inside this container and lose it on the next
# deploy, so it does not start at all.
CMD ["sh", "-c", ": \"${DATABASE_URL:?is required: the Postgres 16 service}\" && exec node --import tsx src/index.ts"]
