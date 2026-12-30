# Image of the x402 demo resource.
# The build context is the repository root, because it uses the workspace packages:
#   docker build -f apps/resource-server/Dockerfile .
#
# Node runs the TypeScript sources through tsx, there is no build step.
FROM node:22-slim

RUN npm install -g pnpm@10.28.2
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@pera/resource-server..."

ENV NODE_ENV=production \
    PORT=4021
USER node
WORKDIR /app/apps/resource-server
EXPOSE 4021

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4021) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--import", "tsx", "src/index.ts"]
