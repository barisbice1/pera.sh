# Image of the Base Sepolia mint relayer. It opens no port.
# The build context is the repository root, because it uses the workspace packages:
#   docker build -f apps/relayer/Dockerfile .
#
# Node runs the TypeScript sources through tsx, there is no build step.
FROM node:22-slim

RUN npm install -g pnpm@10.28.2
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@pera/relayer..."

ENV NODE_ENV=production
USER node
WORKDIR /app/apps/relayer

CMD ["node", "--import", "tsx", "src/main.ts"]
