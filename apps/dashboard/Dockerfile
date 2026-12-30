# Image of the web interface: the landing page, the docs and the dashboard, served as static files.
# The build context is the repository root, because it uses the workspace packages:
#   docker build -f apps/dashboard/Dockerfile .
FROM node:22-slim AS build

RUN npm install -g pnpm@10.28.2
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter "@pera/dashboard..."

# Public values, built into the page. A build without one of them stops here.
ARG VITE_API_URL
ARG VITE_PRIVY_APP_ID
ARG VITE_PRIVY_SIGNER_ID
RUN : "${VITE_API_URL:?}" "${VITE_PRIVY_APP_ID:?}" "${VITE_PRIVY_SIGNER_ID:?}" \
  && pnpm --filter @pera/dashboard build \
  && node apps/dashboard/nginx.mjs apps/dashboard/dist "$VITE_API_URL" > /app/nginx.conf

FROM nginx:1.29-alpine
COPY --from=build /app/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/dashboard/dist /usr/share/nginx/html
EXPOSE 80
