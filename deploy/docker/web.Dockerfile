# syntax=docker/dockerfile:1
# The map (plan 15): the Vite build served by nginx, which also forwards /api to
# the query API and /live to the live gateway, like Vite's dev proxy.
#
#   docker build -f deploy/docker/web.Dockerfile -t majid-web:dev .
#   docker run -e OIDC_ISSUER=https://sso.example.com/realms/majid ...   (sign-in, at start)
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
RUN npm run build -w web

FROM nginxinc/nginx-unprivileged:1.29-alpine
# The base image's packages as of today's security updates (CI scans the image).
USER root
RUN apk upgrade --no-cache
USER 101
COPY deploy/docker/web.nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/web/dist /usr/share/nginx/html
ENV QUERY_API_UPSTREAM=http://majid-query-api:8090 LIVE_UPSTREAM=http://majid-live-gateway:8091
# Sign-in on the map, read at start into /config.js: the OIDC issuer (empty: no
# sign-in button) and this map's public client.
ENV OIDC_ISSUER="" OIDC_CLIENT_ID="majid-web"
EXPOSE 8080
