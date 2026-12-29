# syntax=docker/dockerfile:1
# The map (plan 15): the Vite build served by nginx, which also forwards /api to
# the query API and /live to the live gateway, like Vite's dev proxy.
#
#   docker build -f deploy/docker/web.Dockerfile -t majid-web:dev .
#   (with sign-in: --build-arg VITE_OIDC_ISSUER=https://sso.example.com/realms/majid)
FROM node:22.22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY web/package.json ./web/package.json
COPY packages ./packages
COPY services ./services
# Behind a TLS-inspecting proxy, pass its CA as the optional `npm_ca` build secret
# (and HTTPS_PROXY as a build arg); without it this is a plain `npm ci`.
RUN --mount=type=secret,id=npm_ca,required=false \
    find packages services -type f ! -name package.json -delete && \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi && \
    npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY web ./web
# Sign-in on the map: the OIDC issuer and this map's public client, built in
# (Vite inlines VITE_* at build time). Empty: no sign-in button.
ARG VITE_OIDC_ISSUER=""
ARG VITE_OIDC_CLIENT_ID="majid-web"
RUN VITE_OIDC_ISSUER="$VITE_OIDC_ISSUER" VITE_OIDC_CLIENT_ID="$VITE_OIDC_CLIENT_ID" npm run build -w web

FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY deploy/docker/web.nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/web/dist /usr/share/nginx/html
ENV QUERY_API_UPSTREAM=http://majid-query-api:8090 LIVE_UPSTREAM=http://majid-live-gateway:8091
EXPOSE 8080
