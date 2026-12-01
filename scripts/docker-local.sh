#!/usr/bin/env bash
# Run MindXYZ locally through the deploy stack (server + workspace host + Caddy) at https://localhost.
# Uses deploy/Dockerfile, deploy/docker-compose.yml and deploy/Caddyfile as they are.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$ROOT/deploy"
CONFIG_DIR="$HOME/.config/mindxyz"
# The settings file holds the login secrets, so it lives outside every workspace.
ENV_FILE="${MINDXYZ_ENV_FILE:-$CONFIG_DIR/local.env}"
PASSWORD_FILE="$CONFIG_DIR/local-password.txt"
IMAGE="mindxyz:latest"

usage() {
  cat << 'EOF'
Usage: scripts/docker-local.sh [command] [options]

Commands:
  up        Build the image, create the settings file on first run, start the stack (default)
  down      Stop and remove the containers (volumes are kept)
  restart   Restart the server only; terminals keep running (--all: everything)
  rotate    New session secret and new login password (signs everyone out)
  check     Check that terminals cannot read the secrets
  logs      Show recent logs (add -f to follow)
  status    Show the containers
  cert      Save Caddy's local root certificate and print how to trust it in Windows

Options:
  --workspace DIR     (up, first run) host folder mounted at /workspace (default: ~/projects)
  --no-build          (up) start with the existing image instead of rebuilding it
  --random-password   (up, rotate) generate the password and save it to
                      ~/.config/mindxyz/local-password.txt (mode 600) instead of asking
  --all               (restart) restart every container, which ends running terminals

The settings file is ~/.config/mindxyz/local.env (or $MINDXYZ_ENV_FILE). The login password is
read from $MINDXYZ_PASSWORD, generated with --random-password, or asked for.
EOF
}

die() { echo "error: $*" >&2; exit 1; }
warn() { echo "warning: $*" >&2; }

compose() {
  [[ -f "$ENV_FILE" ]] || die "no settings file at $ENV_FILE; run '$0 up' first."
  MINDXYZ_ENV_FILE="$ENV_FILE" docker compose --env-file "$ENV_FILE" -f "$DEPLOY/docker-compose.yml" "$@"
}

env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | tr -d "'\""; }

# True when path $1 is $2 or inside it.
is_inside() {
  local p q
  p="$(realpath -m "$1")"
  q="$(realpath -m "$2")"
  [[ "$p" == "$q" || "$p" == "$q"/* ]]
}

# Earlier versions kept the settings in deploy/.env, inside the repository and so inside the
# workspace, where the IDE, its terminals and anything they run could read the secrets.
migrate_old_env() {
  local old="$DEPLOY/.env"
  [[ -f "$old" ]] || return 0
  if [[ -f "$ENV_FILE" ]]; then
    warn "$old still exists next to $ENV_FILE; delete it (it is readable from the IDE)."
    return 0
  fi
  mkdir -p "$(dirname "$ENV_FILE")"
  chmod 700 "$(dirname "$ENV_FILE")"
  mv "$old" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  warn "moved $old to $ENV_FILE. It was readable from inside the IDE: run '$0 rotate'."
}

build_image() {
  local -a buildenv=()
  if ! docker buildx version > /dev/null 2>&1; then
    echo "docker buildx is not installed; using the legacy builder (install docker-buildx for BuildKit)."
    buildenv=(DOCKER_BUILDKIT=0)
  fi
  echo "Building $IMAGE ..."
  # LANGUAGE_SERVERS=none leaves the bundled language servers out of the image (about 150 MB).
  env "${buildenv[@]}" docker build -f "$DEPLOY/Dockerfile" -t "$IMAGE" \
    --build-arg "LANGUAGE_SERVERS=${LANGUAGE_SERVERS:-bundled}" "$ROOT"
}

# Prints a password: $MINDXYZ_PASSWORD, a generated one (saved to PASSWORD_FILE), or asked for.
choose_password() {
  local pw="${MINDXYZ_PASSWORD:-}" pw2
  if [[ -n "$pw" ]]; then
    printf '%s' "$pw"
  elif [[ "$RANDOM_PASSWORD" == 1 ]]; then
    pw="$(openssl rand -base64 18 | tr -d '\n/+=' | cut -c1-20)"
    (umask 077 && printf '%s\n' "$pw" > "$PASSWORD_FILE")
    echo "New password saved to $PASSWORD_FILE (read it, then delete the file)." >&2
    printf '%s' "$pw"
  else
    [[ -t 0 ]] || die "no password: set MINDXYZ_PASSWORD, use --random-password, or run in a terminal."
    read -rsp "MindXYZ login password (at least 8 characters): " pw && echo >&2
    read -rsp "Repeat it: " pw2 && echo >&2
    [[ "$pw" == "$pw2" ]] || die "the passwords do not match."
    printf '%s' "$pw"
  fi
}

hash_password() {
  printf '%s' "$1" | docker run --rm -i "$IMAGE" node /app/dist/hash-password.js --raw ||
    die "could not hash the password."
}

new_secret() { openssl rand -base64 48 | tr -d '\n'; }

create_env() {
  if [[ -f "$ENV_FILE" ]]; then
    echo "Using settings file $ENV_FILE"
    return
  fi
  local ws="${WORKSPACE:-$HOME/projects}"
  mkdir -p "$ws"
  ws="$(cd "$ws" && pwd)"
  is_inside "$ENV_FILE" "$ws" && die "the settings file $ENV_FILE would be inside the workspace $ws."
  if [[ "$(stat -c %u "$ws")" != 1000 ]]; then
    warn "$ws is not owned by uid 1000; the container user may not be able to write to it."
  fi

  local pw hash
  pw="$(choose_password)"
  hash="$(hash_password "$pw")"
  mkdir -p "$(dirname "$ENV_FILE")"
  chmod 700 "$(dirname "$ENV_FILE")"
  (
    umask 077
    cat > "$ENV_FILE" << EOF
# MindXYZ local stack settings, created by scripts/docker-local.sh on $(date -Iseconds).
# Holds the login secrets: keep it outside every workspace. See deploy/.env.example.
MINDXYZ_DOMAIN=localhost
WORKSPACE_DIR='$ws'
SESSION_SECRET='$(new_secret)'
AUTH_PASSWORD_HASH='$hash'
EOF
  )
  echo "Created $ENV_FILE (workspace: $ws)"
}

# Replace KEY='value' lines in the settings file, keeping everything else.
set_env_value() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  grep -v "^$key=" "$ENV_FILE" > "$tmp" || true
  printf "%s='%s'\n" "$key" "$value" >> "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

rotate() {
  [[ -f "$ENV_FILE" ]] || die "no settings file at $ENV_FILE; run '$0 up' first."
  docker image inspect "$IMAGE" > /dev/null 2>&1 || die "$IMAGE does not exist yet; run '$0 up'."
  local pw hash
  pw="$(choose_password)"
  hash="$(hash_password "$pw")"
  set_env_value SESSION_SECRET "$(new_secret)"
  set_env_value AUTH_PASSWORD_HASH "$hash"
  echo "Rotated the session secret and the password in $ENV_FILE; every session is signed out."
  # Only the server holds the secrets; recreating it reloads them and leaves terminals running.
  # --no-deps: --force-recreate would otherwise recreate the workspace container too.
  compose up -d --no-build --no-deps --force-recreate mindxyz
  wait_ready
}

wait_healthy() {
  local service="$1" cid s=""
  cid="$(compose ps -q "$service")"
  for _ in $(seq 1 90); do
    s="$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2> /dev/null || true)"
    [[ "$s" == healthy ]] && return 0
    sleep 1
  done
  compose logs --tail 30 "$service"
  die "$service did not become healthy (status: ${s:-unknown})."
}

wait_ready() {
  local domain health
  domain="$(env_value MINDXYZ_DOMAIN)"
  wait_healthy workspace
  wait_healthy mindxyz
  for _ in $(seq 1 30); do
    health="$(curl -skf --resolve "$domain:443:127.0.0.1" "https://$domain/api/health" || true)"
    if [[ "$health" == *'"workspace":"ok"'* ]]; then
      echo
      echo "MindXYZ is running at https://$domain"
      [[ "$domain" == localhost ]] &&
        echo "The browser will warn about the certificate until you trust Caddy's local CA: $0 cert"
      return 0
    fi
    sleep 1
  done
  compose logs --tail 30 caddy mindxyz
  die "https://$domain/api/health did not report a working workspace host (got: ${health:-nothing})."
}

# R1/R2 deploy check: the secrets must be out of reach of everything the terminals run.
check() {
  local fail=0 ws out
  ws="$(env_value WORKSPACE_DIR)"
  ws="${ws:-$DEPLOY/workspace}"
  if is_inside "$ENV_FILE" "$ws"; then
    echo "FAIL settings file $ENV_FILE is inside the workspace $ws"
    fail=1
  else
    echo "PASS settings file is outside the workspace"
  fi
  if [[ -f "$DEPLOY/.env" ]] && is_inside "$DEPLOY/.env" "$ws"; then
    echo "FAIL $DEPLOY/.env exists inside the workspace"
    fail=1
  fi
  # Runs inside the workspace container as the terminal user. Prints PASS/FAIL lines only,
  # never a secret value.
  out="$(compose exec -T workspace sh -s << 'PROBE'
leak=0
for p in /proc/[0-9]*; do
  if grep -qa -e SESSION_SECRET= -e AUTH_PASSWORD_HASH= "$p/environ" 2>/dev/null; then
    echo "FAIL secrets visible in $p/environ ($(cat "$p/comm" 2>/dev/null))"
    leak=1
  fi
done
[ "$leak" = 0 ] && echo "PASS no process the terminals can see holds the secrets"
if ps -eo args | grep -q '[d]ist/index.js'; then
  echo "FAIL the server process is visible from the terminals"
else
  echo "PASS the server process is not visible from the terminals"
fi
echo "INFO terminals run as $(id -un) (uid $(id -u))"
PROBE
  )"
  echo "$out"
  [[ "$out" == *FAIL* ]] && fail=1
  return "$fail"
}

save_cert() {
  local out="$DEPLOY/caddy-root.crt"
  compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$out.tmp" 2> /dev/null || {
    rm -f "$out.tmp"
    die "Caddy is not running or has no local CA yet; run '$0 up' first."
  }
  mv "$out.tmp" "$out"
  echo "Saved $out"
  if command -v wslpath > /dev/null; then
    echo
    echo "To trust it in Windows for your user only (no admin needed), run in PowerShell:"
    echo "  certutil -user -addstore Root \"$(wslpath -w "$out")\""
    echo "then restart the browser. Firefox keeps its own list: Settings > Certificates > Import."
  else
    echo "Import it into your OS or browser trust store to remove the certificate warning."
  fi
}

cmd="up"
if [[ $# -gt 0 && "$1" != -* ]]; then
  cmd="$1"
  shift
fi
WORKSPACE=""
BUILD=1
ALL=0
RANDOM_PASSWORD=0
FOLLOW=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --workspace)
      [[ $# -ge 2 ]] || die "--workspace needs a folder."
      WORKSPACE="$2"
      shift 2
      ;;
    --no-build) BUILD=0; shift ;;
    --random-password) RANDOM_PASSWORD=1; shift ;;
    --all) ALL=1; shift ;;
    -f | --follow) FOLLOW=(-f); shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

command -v docker > /dev/null || die "docker is not installed."
docker info > /dev/null 2>&1 || die "cannot reach Docker; is it running and are you in the docker group?"
migrate_old_env

case "$cmd" in
  up)
    if [[ "$BUILD" == 1 ]]; then
      build_image
    elif ! docker image inspect "$IMAGE" > /dev/null 2>&1; then
      die "$IMAGE does not exist yet; run without --no-build."
    fi
    create_env
    compose up -d --no-build --remove-orphans
    wait_ready
    ;;
  down) compose down ;;
  restart)
    if [[ "$ALL" == 1 ]]; then compose restart; else compose restart mindxyz; fi
    wait_ready
    ;;
  rotate) rotate ;;
  check) check ;;
  logs) compose logs --tail 100 "${FOLLOW[@]}" ;;
  status) compose ps ;;
  cert) save_cert ;;
  help) usage ;;
  *) die "unknown command: $cmd (see --help)" ;;
esac
