# syntax=docker/dockerfile:1
# One image for every Node service (plan 15). Services run from TypeScript with
# tsx, as in development; the Helm chart picks the service by its command, e.g.
#   node --import tsx services/query-api/src/main.ts
#
#   docker build -t majid-services:dev .
FROM node:22.22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY services ./services
COPY web/package.json ./web/package.json
# Only the manifests matter for the install; sources are copied in the next stage.
# Behind a TLS-inspecting proxy, pass its CA as the optional `npm_ca` build secret
# (and HTTPS_PROXY as a build arg); without it this is a plain `npm ci`.
RUN --mount=type=secret,id=npm_ca,required=false \
    find packages services -type f ! -name package.json -delete && \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi && \
    npm ci --omit=dev --no-audit --no-fund

FROM node:22.22-bookworm-slim
# The base image's packages as of today's security updates, and no npm: the
# services run with node alone, and npm's own bundled dependencies carry most of
# the image's known vulnerabilities (CI scans the image, scripts/image-scan.sh).
RUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/* && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages ./packages
COPY services ./services
COPY db ./db
# Workspace packages resolve through node_modules symlinks to these folders.
USER node
ENTRYPOINT ["node", "--import", "tsx"]
CMD ["services/query-api/src/main.ts"]
