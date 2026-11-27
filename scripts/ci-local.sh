#!/usr/bin/env bash
# Runs the CI checks (.github/workflows/ci.yml) on this machine and stops at the first failure.
#   scripts/ci-local.sh           everything except the Docker image
#   scripts/ci-local.sh --docker  also build and smoke-test the image
# The browser tests need Chromium once: pnpm exec playwright install chromium
# (on a bare Linux machine also its libraries: sudo pnpm exec playwright install-deps chromium).
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n=== %s\n' "$*"; }

step format;     pnpm -s format:check
step typecheck;  pnpm -s typecheck
step lint;       pnpm -s lint
step build;      pnpm -s build   # first: the bridge test runs dist/mcp-stdio.cjs
step test;       pnpm -s test
step e2e;        pnpm -s test:e2e
if command -v shellcheck >/dev/null; then
  step shellcheck; shellcheck -S warning deploy/install.sh scripts/*.sh
else
  echo "shellcheck not installed: skipped"
fi

if [ "${1:-}" = "--docker" ]; then
  step docker
  if docker buildx version >/dev/null 2>&1; then
    docker build -f deploy/Dockerfile -t mindxyz:ci .
  else
    DOCKER_BUILDKIT=0 docker build -f deploy/Dockerfile -t mindxyz:ci .
  fi
  test "$(docker run --rm mindxyz:ci id -un)" = node
  if docker run --rm -e HOST_SOCKET=/tmp/h.sock -e SESSION_SECRET=x mindxyz:ci node /app/dist/host.js 2>/dev/null; then
    echo "host.js started with SESSION_SECRET set" >&2
    exit 1
  fi
fi
printf '\nAll checks passed.\n'
