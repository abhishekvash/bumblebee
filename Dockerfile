# syntax=docker/dockerfile:1.7
# Bumblebee: one image, one process. Every scanner is pinned by version AND sha256 (see docs/scanners.md for sources).

ARG NODE_VERSION=24.22.3

# ─── scanners: download + verify, per arch ───────────────────────────────
FROM debian:bookworm-slim AS scanners
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /out

# betterleaks v1.10.1 (sha256 from release checksums.txt)
ARG BETTERLEAKS_VERSION=1.10.1
ARG BETTERLEAKS_SHA256_amd64=c174b42d7aa60caf58c0c3e555c0e4bed01fe6b0d99a412bce777b5af4ce913e
ARG BETTERLEAKS_SHA256_arm64=62a63199f9f61a6b5e5a6f58f048493db20fbc8c770014f4d903a4d97886e1bf
RUN set -eux; \
    case "$TARGETARCH" in amd64) a=x64; s=$BETTERLEAKS_SHA256_amd64;; arm64) a=arm64; s=$BETTERLEAKS_SHA256_arm64;; *) exit 1;; esac; \
    curl -fsSLo bl.tgz "https://github.com/betterleaks/betterleaks/releases/download/v${BETTERLEAKS_VERSION}/betterleaks_${BETTERLEAKS_VERSION}_linux_${a}.tar.gz"; \
    echo "$s  bl.tgz" | sha256sum -c -; tar -xzf bl.tgz betterleaks; rm bl.tgz

# osv-scanner v2.7.1 (sha256 from release osv-scanner_SHA256SUMS)
ARG OSV_VERSION=2.7.1
ARG OSV_SHA256_amd64=fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8
ARG OSV_SHA256_arm64=983d22fbad9724514e3fcc6acc83b5fa64c5ffa6b0d9f510028f22c1b223ff81
RUN set -eux; \
    case "$TARGETARCH" in amd64) s=$OSV_SHA256_amd64;; arm64) s=$OSV_SHA256_arm64;; *) exit 1;; esac; \
    curl -fsSLo osv-scanner "https://github.com/google/osv-scanner/releases/download/v${OSV_VERSION}/osv-scanner_linux_${TARGETARCH}"; \
    echo "$s  osv-scanner" | sha256sum -c -; chmod +x osv-scanner

# opengrep v2.0.0 (no checksum file upstream; sha256 recorded by us on 2026-11-20, sigstore .sig/.cert also published)
ARG OPENGREP_VERSION=2.0.0
ARG OPENGREP_SHA256_amd64=37e93f4da5fd04a18c5c1febbdd12f7e98dfccd4d0c9cf2593bcb25eeb462da0
ARG OPENGREP_SHA256_arm64=6257b65423a744b704af2ff9beeb8f222c2f6925236af386b56b031d4c06d6d8
RUN set -eux; \
    case "$TARGETARCH" in amd64) a=x86; s=$OPENGREP_SHA256_amd64;; arm64) a=aarch64; s=$OPENGREP_SHA256_arm64;; *) exit 1;; esac; \
    curl -fsSLo opengrep "https://github.com/opengrep/opengrep/releases/download/v${OPENGREP_VERSION}/opengrep_linux_${a}"; \
    echo "$s  opengrep" | sha256sum -c -; chmod +x opengrep

# ruff 0.17.6 (sha256 from upstream .sha256 files)
ARG RUFF_VERSION=0.17.6
ARG RUFF_SHA256_amd64=94b33791f48cd54ab35ad673a443a5c001d3e6d87effeaba9899070b700d45f3
ARG RUFF_SHA256_arm64=d4eea36ee6228f6c6bbcf0aea4ebf66fe0e595eedc6cffe628d7b8ba3623390f
RUN set -eux; \
    case "$TARGETARCH" in amd64) a=x86_64; s=$RUFF_SHA256_amd64;; arm64) a=aarch64; s=$RUFF_SHA256_arm64;; *) exit 1;; esac; \
    curl -fsSLo ruff.tgz "https://github.com/astral-sh/ruff/releases/download/${RUFF_VERSION}/ruff-${a}-unknown-linux-gnu.tar.gz"; \
    echo "$s  ruff.tgz" | sha256sum -c -; tar -xzf ruff.tgz --strip-components=1 "ruff-${a}-unknown-linux-gnu/ruff"; rm ruff.tgz

# actionlint 1.7.12 (sha256 from upstream checksums.txt)
ARG ACTIONLINT_VERSION=1.7.12
ARG ACTIONLINT_SHA256_amd64=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
ARG ACTIONLINT_SHA256_arm64=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
RUN set -eux; \
    case "$TARGETARCH" in amd64) s=$ACTIONLINT_SHA256_amd64;; arm64) s=$ACTIONLINT_SHA256_arm64;; *) exit 1;; esac; \
    curl -fsSLo al.tgz "https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_linux_${TARGETARCH}.tar.gz"; \
    echo "$s  al.tgz" | sha256sum -c -; tar -xzf al.tgz actionlint; rm al.tgz

# hadolint 2.15.1 (GPL-3.0, unmodified binary; sha256 recorded by us on 2026-11-20, no upstream checksum file)
ARG HADOLINT_VERSION=2.15.1
ARG HADOLINT_SHA256_amd64=c7187db94eeeeca956519a6af171adc31453941a1e777961f6e680f697c8c507
ARG HADOLINT_SHA256_arm64=f6198ef8090f404dbb771abfee086eb8c48ac177f30da7fd3510aca35b344b5d
RUN set -eux; \
    case "$TARGETARCH" in amd64) a=x86_64; s=$HADOLINT_SHA256_amd64;; arm64) a=arm64; s=$HADOLINT_SHA256_arm64;; *) exit 1;; esac; \
    curl -fsSLo hadolint "https://github.com/hadolint/hadolint/releases/download/v${HADOLINT_VERSION}/hadolint-linux-${a}"; \
    echo "$s  hadolint" | sha256sum -c -; chmod +x hadolint

# zizmor 1.32.0 (sha256 recorded by us on 2026-11-20)
ARG ZIZMOR_VERSION=1.32.0
ARG ZIZMOR_SHA256_amd64=bb110cc765eca9cd7efb2e284a956be5974c60027b0970f16397d86208a9957b
ARG ZIZMOR_SHA256_arm64=cb152b207f815116d7fa1c1ee4614f61578803351395052908095e79adfd9fd0
RUN set -eux; \
    case "$TARGETARCH" in amd64) a=x86_64; s=$ZIZMOR_SHA256_amd64;; arm64) a=aarch64; s=$ZIZMOR_SHA256_arm64;; *) exit 1;; esac; \
    curl -fsSLo zz.tgz "https://github.com/zizmorcore/zizmor/releases/download/v${ZIZMOR_VERSION}/zizmor-${a}-unknown-linux-gnu.tar.gz"; \
    echo "$s  zz.tgz" | sha256sum -c -; tar -xzf zz.tgz zizmor; rm zz.tgz

# ─── bb-runas: setuid helper that runs tools as bbtool (deploy/bb-runas.c) ───
FROM debian:bookworm-slim AS runas
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
COPY deploy/bb-runas.c /src/bb-runas.c
RUN mkdir -p /out && gcc -O2 -Wall -Wextra -Werror -D_FORTIFY_SOURCE=2 -fstack-protector-strong -fPIE -pie \
      -Wl,-z,relro,-z,now -o /out/bb-runas /src/bb-runas.c

# ─── app deps ────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-bookworm-slim AS deps
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod=false
COPY tsconfig.json ./
COPY vendor ./vendor
RUN npx tsc -p vendor/pi-claude-code/tsconfig.json && cp vendor/pi-claude-code/src/inert-mcp.mjs vendor/pi-claude-code/dist/

# ─── prod deps: runtime ships only production dependencies (no TypeScript/Biome/types/pino-pretty) ───
FROM node:${NODE_VERSION}-bookworm-slim AS prod-deps
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

# ─── runtime ─────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-bookworm-slim
# git for mirrors/worktrees, ripgrep for literal search, tini for signal handling
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates tini && rm -rf /var/lib/apt/lists/*
# OCR + Claude Code CLI, pinned. Claude auto-update is disabled at runtime (DISABLE_AUTOUPDATER=1).
ARG OCR_VERSION=1.13.13
ARG CLAUDE_CODE_VERSION=2.1.328
ARG FALLOW_VERSION=3.44.0
RUN npm install -g "@alibaba-group/open-code-review@${OCR_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "fallow@${FALLOW_VERSION}" && npm cache clean --force
# python3 runs the vendored jev.py (design-check extract; BB_JEV_IMPL=py fallback)
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
COPY --from=scanners /out/ /usr/local/bin/
# `bumblebee` runs the server. Everything that reads PR content (scanners, OCR, ast-grep, rg, jev.py) runs as
# `bbtool` through the setuid helper bb-runas, which only `bumblebee` may execute. bbtool can read mirrors and
# worktrees but not /data/auth, the DB, the index/atlas or the App key; the server checks this at startup
# (src/tooluser.ts). Don't run the container with no-new-privileges: it disables the helper and the server won't start.
RUN groupadd -g 10002 bbtool && useradd -m -u 10002 -g bbtool bbtool \
 && useradd -m -u 10001 -G bbtool bumblebee
COPY --from=runas /out/bb-runas /usr/local/bin/bb-runas
RUN chown root:bumblebee /usr/local/bin/bb-runas && chmod 4750 /usr/local/bin/bb-runas
# A fresh named volume copies this ownership and mode. bbtool may list /data (osv-scanner walks down from /), but every
# private entry in it is 0700/0600.
RUN mkdir -p /data && chown bumblebee:bbtool /data && chmod 0750 /data
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=deps /app/vendor ./vendor
COPY package.json tsconfig.json ./
COPY src ./src
COPY rules ./rules
ENV NODE_ENV=production \
    BB_DATA_DIR=/data \
    CLAUDE_CONFIG_DIR=/data/auth/claude \
    DISABLE_AUTOUPDATER=1 \
    DO_NOT_TRACK=1 \
    BB_TOOL_RUNAS=/usr/local/bin/bb-runas \
    BB_TOOL_HOME=/home/bbtool \
    BB_OCR_HOME=/data/ocr-home
VOLUME ["/data"]
USER bumblebee
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/main.ts"]
