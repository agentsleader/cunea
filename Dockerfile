# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS viewer
WORKDIR /app
COPY . .
RUN mkdir -p /viewer-dist \
    && if [ -f apps/viewer/package.json ]; then \
        if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; \
        else npm install --no-audit --no-fund; fi \
        && CI=1 EXPO_NO_TELEMETRY=1 npm run export --workspace=apps/viewer \
        && cp -a apps/viewer/dist/. /viewer-dist/; \
    fi

FROM node:24-bookworm-slim
ARG TARGETARCH
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) sha=4446615151954aa0dd107f69f93cbc643058d891c685c02ac93c385c67c5b922 ;; \
      arm64) sha=60cf1bd3fa7fe6fbcbcba94fc61fc628a7576b14e4b485609b68160c86900b58 ;; \
      *) echo 'go2rtc requires amd64 or arm64.' >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl ffmpeg socat; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL --retry 3 -o /usr/local/bin/go2rtc \
      "https://github.com/AlexxIT/go2rtc/releases/download/v1.10.0/go2rtc_linux_${TARGETARCH}"; \
    echo "$sha  /usr/local/bin/go2rtc" | sha256sum -c -; \
    chmod +x /usr/local/bin/go2rtc; \
    install -d -o node -g node -m 0700 /data

WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY services/monitor ./services/monitor
RUN npm install --omit=dev --no-audit --no-fund --package-lock=false
COPY --from=viewer /viewer-dist/ ./apps/viewer/dist/

ENV NODE_ENV=production HOME=/data GO2RTC_BIN=/usr/local/bin/go2rtc PORT=4310
USER node
EXPOSE 4310
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD curl -fsS -o /dev/null http://127.0.0.1:4310/api/snapshot || exit 1
CMD ["node", "services/monitor/src/server.ts"]
