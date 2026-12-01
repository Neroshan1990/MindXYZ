# syntax=docker/dockerfile:1
# MindXYZ image. Build from the repository root:
#   docker build -f deploy/Dockerfile -t mindxyz .
# Usually run through deploy/docker-compose.yml (adds Caddy for HTTPS).

ARG NODE_IMAGE=node:26-bookworm-slim
ARG PNPM_VERSION=12.16.1

# ---------------------------------------------------------------- build
FROM ${NODE_IMAGE} AS build
ARG PNPM_VERSION
# Language servers for the editor (TypeScript, Python, JSON/CSS/HTML/YAML/Dockerfile, Bash), about
# 150 MB: bundled (default) or none (--build-arg LANGUAGE_SERVERS=none; servers on PATH still work).
ARG LANGUAGE_SERVERS=bundled
# node-pty compiles a native addon.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g "pnpm@${PNPM_VERSION}"
WORKDIR /src

# Dependencies first, so this layer is reused until a package.json or the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build \
 && pnpm --filter @mindxyz/server deploy --prod /out/deploy \
 && case "$LANGUAGE_SERVERS" in \
      bundled) ;; \
      none) node deploy/prune-language-servers.mjs /out/deploy ;; \
      *) echo "LANGUAGE_SERVERS must be bundled or none" >&2; exit 1 ;; \
    esac \
 && mkdir -p /out/app \
 && cp -r /out/deploy/dist /out/deploy/node_modules /out/deploy/package.json /out/app/ \
 && cp -r packages/web/dist /out/web

# ---------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
ARG PNPM_VERSION
# Tools available in the IDE's terminals. EXTRA_PACKAGES adds build tooling by default;
# pass --build-arg EXTRA_PACKAGES="" for a slimmer image, or add your own (e.g. "golang").
ARG EXTRA_PACKAGES="build-essential python3"
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tini bash git ripgrep tar gzip ca-certificates curl openssh-client less procps nano \
      ${EXTRA_PACKAGES} \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "pnpm@${PNPM_VERSION}" \
 && npm cache clean --force

COPY --from=build /out/app /app
COPY --from=build /out/web /app/web

# The image's built-in unprivileged user (uid 1000). One image, two roles (see docker-compose.yml):
#   server:          node /app/dist/index.js  (login, secrets, web app; state in /data)
#   workspace host:  node /app/dist/host.js   (files and terminals; no secrets)
# They talk over a unix socket in /run/mindxyz, a volume both containers mount.
RUN mkdir -p /workspace /run/mindxyz /data \
 && chown node:node /workspace /run/mindxyz /data
USER node
WORKDIR /workspace

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    WORKSPACE_ROOT=/workspace \
    WEB_DIST=/app/web \
    DATA_DIR=/data \
    SHELL=/bin/bash

EXPOSE 3000
# For the server role; docker-compose.yml gives the workspace host its own check.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# tini reaps the terminals' child processes and forwards signals for a clean shutdown.
ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/dist/index.js"]
