# Use multi-platform index digests so amd64 and arm64 resolve their native image.
FROM --platform=$BUILDPLATFORM golang:1.24.13-bookworm@sha256:1a6d4452c65dea36aac2e2d606b01b4a029ec90cc1ae53890540ce6173ea77ac AS go-base

FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node-base
WORKDIR /app
# The slim Node base lacks trusted roots before the first signed APT install.
COPY --from=go-base /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources

# Build native Node dependencies on the same Debian base used by the app.
# A managed builder can supply its trusted CA bundle as the build_ca secret.
FROM node-base AS node-build
RUN --mount=type=secret,id=build_ca,mode=0444 \
  ca_file=/etc/ssl/certs/ca-certificates.crt \
  && if [ -f /run/secrets/build_ca ]; then ca_file=/run/secrets/build_ca; fi \
  && apt-get -o "Acquire::https::CAInfo=$ca_file" update --error-on=any \
  && apt-get -o "Acquire::https::CAInfo=$ca_file" install -y --no-install-recommends ca-certificates curl g++ git make python3 \
  && rm -rf /var/lib/apt/lists/* \
  && NODE_EXTRA_CA_CERTS="$ca_file" npm install -g pnpm@10.28.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches

FROM node-build AS builder
RUN --mount=type=secret,id=build_ca,mode=0444 \
  if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi \
  && pnpm install --frozen-lockfile --prod=false
COPY . .
RUN pnpm build

# Build both Agent architectures and verify the pinned forwarding runtimes.
FROM go-base AS agent-assets
WORKDIR /app
COPY . .
RUN --mount=type=secret,id=build_ca,mode=0444 \
  if [ -f /run/secrets/build_ca ]; then export SSL_CERT_FILE=/run/secrets/build_ca CURL_CA_BUNDLE=/run/secrets/build_ca GIT_SSL_CAINFO=/run/secrets/build_ca; fi \
  && bash scripts/build-agent-release.sh

FROM node-build AS xray-assets
COPY scripts/fetch-xray.sh scripts/fetch-hysteria.sh ./scripts/
RUN --mount=type=secret,id=build_ca,mode=0444 \
  if [ -f /run/secrets/build_ca ]; then export CURL_CA_BUNDLE=/run/secrets/build_ca; fi \
  && bash scripts/fetch-xray.sh /opt/xray-assets/v26.11.9 \
  && bash scripts/fetch-hysteria.sh /opt/xray-assets/v2.14.0

FROM node-build AS prod-deps
RUN --mount=type=secret,id=build_ca,mode=0444 \
  if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi \
  && pnpm install --frozen-lockfile --prod

FROM docker:29.9.2-cli@sha256:5e6baf67325a79f64ed3bed6863954d5e05d0f3d4e57cbdb14809346814bbfdb AS docker-cli

FROM node-base AS runner
ARG FORWARDX_VERSION=unknown
ENV NODE_ENV=production \
    PORT=3000 \
    FORWARDX_PORT_MANAGEMENT=docker \
    DATABASE_CONFIG_PATH=/data/database.json \
    SQLITE_PATH=/data/forwardx.db \
    MYSQL_CONFIG_PATH=/data/mysql.json \
    FORWARDX_IMAGE_VERSION=$FORWARDX_VERSION
LABEL org.opencontainers.image.version=$FORWARDX_VERSION \
      org.forwardx.version=$FORWARDX_VERSION

RUN --mount=type=secret,id=build_ca,mode=0444 \
  ca_file=/etc/ssl/certs/ca-certificates.crt \
  && if [ -f /run/secrets/build_ca ]; then ca_file=/run/secrets/build_ca; fi \
  && apt-get -o "Acquire::https::CAInfo=$ca_file" update --error-on=any \
  && apt-get -o "Acquire::https::CAInfo=$ca_file" install -y --no-install-recommends ca-certificates curl git openssl tini \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data
VOLUME ["/data"]

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=agent-assets /app/dist/agent ./dist/agent
COPY --from=xray-assets /opt/xray-assets ./dist/agent
COPY --from=builder /app/THIRD_PARTY_NOTICES.md ./THIRD_PARTY_NOTICES.md
COPY --from=builder /app/client/dist ./client/dist
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/package.json ./

EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
