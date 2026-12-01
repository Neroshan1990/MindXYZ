#!/usr/bin/env bash
# Installs or upgrades MindXYZ as two systemd services:
#   mindxyz-host.service  files and terminals, as the unprivileged "mindxyz" user, no secrets
#   mindxyz.service       login, secrets, web app, as the "mindxyz-srv" user
# Terminals therefore cannot read the server's secrets: the secrets file is 0600 root:root and the
# server runs as another user whose processes the terminals cannot see.
# Run from a checkout of the repository:
#
#   sudo ./deploy/install.sh [options]
#
# Options:
#   --workspace DIR    folder the IDE can edit (default /srv/mindxyz/workspace; created if missing)
#   --port N           port to listen on (default 3000)
#   --host ADDR        address to listen on (default 127.0.0.1; keep it behind a reverse proxy)
#   --install-deps     install missing packages with apt-get (Debian/Ubuntu)
#   --uninstall        stop and remove the service and installed releases
#   --purge            with --uninstall: also remove the config and the mindxyz and mindxyz-srv
#                      users (the workspace folder is never deleted)
#   --prefix DIR       install location (default /opt/mindxyz)
#   --no-service       build and lay out files only; no users, no systemd (for testing)
#   --no-language-servers  leave out the bundled language servers (about 150 MB); servers found
#                      on PATH are still used
#   -h, --help         show this help
#
# Non-interactive installs: set MINDXYZ_PASSWORD_HASH (from `node dist/hash-password.js --raw`)
# instead of being prompted for a password.
#
# Re-running upgrades in place: a new release is built next to the old ones, `current` is switched
# to it, the services restart (which ends running terminals), and the last 3 releases are kept for
# rollback. Config files are created once and never overwritten, but the secrets file's owner and
# mode are reset to root:root 0600 on every run.
set -euo pipefail

NODE_VERSION="${NODE_VERSION:-26.13.0}"
PNPM_VERSION="${PNPM_VERSION:-12.16.1}"
MIN_NODE_MAJOR=22
KEEP_RELEASES=3

PREFIX=/opt/mindxyz
CONFIG_DIR=/etc/mindxyz
WORKSPACE=/srv/mindxyz/workspace
PORT=3000
HOST=127.0.0.1
# Terminals and files run as SERVICE_USER; the server, which holds the secrets, as SERVER_USER.
SERVICE_USER=mindxyz
SERVER_USER=mindxyz-srv
UNIT_PATH=/etc/systemd/system/mindxyz.service
HOST_UNIT_PATH=/etc/systemd/system/mindxyz-host.service
INSTALL_DEPS=0
UNINSTALL=0
PURGE=0
NO_SERVICE=0
NO_LANGUAGE_SERVERS=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[31merror:\033[0m %s\n' "$*" >&2
  exit 1
}
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --workspace) WORKSPACE="${2:?--workspace needs a folder}"; shift 2 ;;
    --port) PORT="${2:?--port needs a number}"; shift 2 ;;
    --host) HOST="${2:?--host needs an address}"; shift 2 ;;
    --install-deps) INSTALL_DEPS=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    --prefix) PREFIX="${2:?--prefix needs a folder}"; shift 2 ;;
    --no-service) NO_SERVICE=1; shift ;;
    --no-language-servers) NO_LANGUAGE_SERVERS=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[[ "$PORT" =~ ^[0-9]+$ ]] || die "--port must be a number"
[[ "$(uname -s)" == Linux ]] || die "MindXYZ installs on Linux only"
if [[ $NO_SERVICE -eq 1 ]]; then
  CONFIG_DIR="$PREFIX/etc"
else
  [[ $EUID -eq 0 ]] || die "run as root (sudo $0 ...), or use --no-service --prefix DIR to test"
  [[ -d /run/systemd/system ]] || die "systemd is not running on this machine"
fi
# Secrets (server only) and workspace settings (host only) are separate files.
CONFIG="$CONFIG_DIR/mindxyz.env"
WSCONFIG="$CONFIG_DIR/workspace.env"

# ------------------------------------------------------------------ uninstall
if [[ $UNINSTALL -eq 1 ]]; then
  if [[ $NO_SERVICE -eq 0 ]]; then
    say "Stopping and removing the services"
    systemctl disable --now mindxyz.service mindxyz-host.service 2> /dev/null || true
    rm -f "$UNIT_PATH" "$HOST_UNIT_PATH"
    systemctl daemon-reload
  fi
  say "Removing $PREFIX"
  rm -rf "$PREFIX"
  if [[ $PURGE -eq 1 ]]; then
    say "Removing $CONFIG_DIR"
    rm -rf "$CONFIG_DIR"
    if [[ $NO_SERVICE -eq 0 ]]; then
      for u in "$SERVER_USER" "$SERVICE_USER"; do
        id "$u" &> /dev/null || continue
        say "Removing user $u (workspace folders are kept)"
        userdel "$u" || warn "could not remove user $u"
      done
      rm -rf "/var/lib/$SERVER_USER"
    fi
  fi
  say "Uninstalled. Workspace folders were not touched."
  exit 0
fi

# ------------------------------------------------------------------ dependencies
missing=()
for cmd in git rg tar python3 make g++ bash; do
  command -v "$cmd" &> /dev/null || missing+=("$cmd")
done
if [[ ${#missing[@]} -gt 0 ]]; then
  if [[ $INSTALL_DEPS -eq 1 ]] && command -v apt-get &> /dev/null; then
    say "Installing packages: git ripgrep tar python3 make g++ ca-certificates curl"
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
      git ripgrep tar python3 make g++ ca-certificates curl
  else
    die "missing commands: ${missing[*]}. Install them (Debian/Ubuntu: rerun with --install-deps)."
  fi
fi

# ------------------------------------------------------------------ node
node_major() { "$1" -p 'process.versions.node.split(".")[0]' 2> /dev/null || echo 0; }

NODE_BIN=""
if command -v node &> /dev/null && [[ $(node_major "$(command -v node)") -ge $MIN_NODE_MAJOR ]]; then
  NODE_BIN="$(command -v node)"
elif [[ -x "$PREFIX/node/bin/node" ]]; then
  NODE_BIN="$PREFIX/node/bin/node"
else
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) die "no Node.js $MIN_NODE_MAJOR+ found, and no official build for $(uname -m); install Node yourself" ;;
  esac
  command -v curl &> /dev/null || die "curl is needed to download Node.js (or install Node $MIN_NODE_MAJOR+ yourself)"
  name="node-v$NODE_VERSION-linux-$arch"
  say "Downloading Node.js $NODE_VERSION"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL -o "$tmp/$name.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  (cd "$tmp" && grep " $name.tar.gz\$" SHASUMS256.txt | sha256sum -c --quiet -) ||
    die "Node.js download failed its checksum"
  mkdir -p "$PREFIX/node"
  tar -xzf "$tmp/$name.tar.gz" -C "$PREFIX/node" --strip-components=1
  NODE_BIN="$PREFIX/node/bin/node"
fi
NODE_DIR="$(dirname "$NODE_BIN")"
say "Using Node.js $("$NODE_BIN" -v) at $NODE_BIN"

# ------------------------------------------------------------------ build
release="$PREFIX/releases/$(date +%Y%m%d-%H%M%S)"
build="$(mktemp -d)"
trap 'rm -rf "$build" "${tmp:-}"' EXIT

say "Building in $build"
tar -C "$REPO_DIR" \
  --exclude=node_modules --exclude=dist --exclude=.git --exclude=coverage \
  --exclude=.env --exclude=deploy/.env --exclude=deploy/workspace \
  -cf - . | tar -C "$build/" -xf -
export PATH="$NODE_DIR:$build/.tools/bin:$PATH"
npm install --silent --global --prefix "$build/.tools" "pnpm@$PNPM_VERSION" > /dev/null
export npm_config_store_dir="${PNPM_STORE_DIR:-$PREFIX/.pnpm-store}"
(
  cd "$build"
  pnpm install --frozen-lockfile --reporter=silent
  pnpm build > "$build/build.log" 2>&1 || {
    tail -30 "$build/build.log" >&2
    exit 1
  }
  pnpm --filter @mindxyz/server deploy --prod --reporter=silent "$build/.deploy"
  if [[ $NO_LANGUAGE_SERVERS -eq 1 ]]; then
    node deploy/prune-language-servers.mjs "$build/.deploy"
  fi
)

say "Installing release $release"
mkdir -p "$release/app"
cp -r "$build/.deploy/dist" "$build/.deploy/node_modules" "$build/.deploy/package.json" "$release/app/"
cp -r "$build/packages/web/dist" "$release/web"
# The service user can read and run the app but not change it.
if [[ $EUID -eq 0 ]]; then chown -R root:root "$release"; fi
chmod -R go-w "$release"

# ------------------------------------------------------------------ user, workspace, config
if [[ $NO_SERVICE -eq 0 ]]; then
  if ! id "$SERVICE_USER" &> /dev/null; then
    say "Creating system user $SERVICE_USER (terminals and files)"
    useradd --system --create-home --home-dir "/var/lib/$SERVICE_USER" --shell /bin/bash \
      --user-group "$SERVICE_USER"
  fi
  if ! id "$SERVER_USER" &> /dev/null; then
    say "Creating system user $SERVER_USER (the server; no shell, no home)"
    useradd --system --no-create-home --home-dir "/var/lib/$SERVER_USER" \
      --shell /usr/sbin/nologin --user-group "$SERVER_USER"
  fi
  # Lets the server open the workspace host's socket in /run/mindxyz (mode 0750, group mindxyz).
  usermod -aG "$SERVICE_USER" "$SERVER_USER"
  if [[ ! -d "$WORKSPACE" ]]; then
    say "Creating workspace $WORKSPACE"
    mkdir -p "$WORKSPACE"
    chown "$SERVICE_USER:$SERVICE_USER" "$WORKSPACE"
  fi
else
  mkdir -p "$WORKSPACE"
fi
mkdir -p "$CONFIG_DIR"

# Secrets for the server only.
if [[ -f "$CONFIG" ]]; then
  say "Keeping existing config $CONFIG"
else
  say "Creating config $CONFIG"
  hash="${MINDXYZ_PASSWORD_HASH:-}"
  if [[ -z "$hash" ]]; then
    [[ -t 0 ]] || die "no terminal to ask for a password: set MINDXYZ_PASSWORD_HASH"
    echo "Choose the MindXYZ login password (at least 8 characters)."
    hash="$("$NODE_BIN" "$release/app/dist/hash-password.js" --raw)"
  fi
  [[ "$hash" == \$argon2* ]] || die "the password hash does not look like an argon2 hash"
  secret="$("$NODE_BIN" -e 'process.stdout.write(require("crypto").randomBytes(48).toString("base64"))')"
  (
    umask 077
    cat > "$CONFIG" << EOF
# MindXYZ server settings, read by systemd as root (mode 0600 root:root): no user can read them,
# least of all the terminals. Changing the password hash or the secret logs everyone out.
HOST=$HOST
PORT=$PORT
SESSION_SECRET='$secret'
AUTH_PASSWORD_HASH='$hash'
# Only for testing over plain HTTP, never on the internet:
# COOKIE_SECURE=false
EOF
  )
fi

# Workspace settings for the host. No secrets: terminals inherit this environment.
if [[ -f "$WSCONFIG" ]]; then
  say "Keeping existing workspace config $WSCONFIG"
else
  # Installs made before the split kept these in the secrets file; carry them over.
  ws_root="$(sed -n 's/^WORKSPACE_ROOT=//p' "$CONFIG" | tail -n 1 | tr -d "'\"")"
  say "Creating workspace config $WSCONFIG"
  cat > "$WSCONFIG" << EOF
# MindXYZ workspace host settings (no secrets here: terminals can read this environment).
WORKSPACE_ROOT=${ws_root:-$WORKSPACE}
SHELL=/bin/bash
# TERMINAL_IDLE_HOURS=24
# MAX_TERMINALS=20
# MAX_UPLOAD_MB=100
EOF
  chmod 0644 "$WSCONFIG"
fi
if grep -qE '^(SESSION_SECRET|AUTH_PASSWORD_HASH)=' "$WSCONFIG"; then
  die "$WSCONFIG contains secrets; the workspace host would refuse to start. Move them to $CONFIG."
fi

# Enforced on every run, so an install from an older version (0640 root:mindxyz, readable by the
# terminals' group) is fixed by upgrading.
if [[ $NO_SERVICE -eq 0 ]]; then
  chown root:root "$CONFIG"
  chmod 0600 "$CONFIG"
  mode="$(stat -c '%a %U:%G' "$CONFIG")"
  [[ "$mode" == "600 root:root" ]] || die "could not secure $CONFIG (it is $mode)"
  say "Secrets file $CONFIG is $mode"
else
  chmod 0600 "$CONFIG"
fi

# ------------------------------------------------------------------ switch release
ln -sfn "$release" "$PREFIX/current.new"
mv -Tf "$PREFIX/current.new" "$PREFIX/current"
# Release folders are named by timestamp, so name order is age order (newest first after -r).
mapfile -t old < <(printf '%s\n' "$PREFIX"/releases/*/ | sort -r | tail -n +$((KEEP_RELEASES + 1)))
for dir in "${old[@]}"; do rm -rf "$dir"; done

if [[ $NO_SERVICE -eq 1 ]]; then
  sock="$PREFIX/run/host.sock"
  say "Done (no service). Start the two processes with:"
  echo "  set -a; . $WSCONFIG; set +a; NODE_ENV=production HOST_SOCKET=$sock \\"
  echo "    $NODE_BIN $PREFIX/current/app/dist/host.js &"
  echo "  set -a; . $CONFIG; set +a; NODE_ENV=production WEB_DIST=$PREFIX/current/web \\"
  echo "    HOST_SOCKET=$sock DATA_DIR=$PREFIX/state $NODE_BIN $PREFIX/current/app/dist/index.js"
  exit 0
fi

# ------------------------------------------------------------------ services
render_unit() {
  sed -e "s|@NODE@|$NODE_BIN|g" -e "s|@PREFIX@|$PREFIX|g" \
    -e "s|@CONFIG@|$CONFIG|g" -e "s|@WSCONFIG@|$WSCONFIG|g" "$1" > "$2"
}
say "Installing $HOST_UNIT_PATH and $UNIT_PATH"
render_unit "$SCRIPT_DIR/systemd/mindxyz-host.service" "$HOST_UNIT_PATH"
render_unit "$SCRIPT_DIR/systemd/mindxyz.service" "$UNIT_PATH"
systemctl daemon-reload
systemctl enable mindxyz-host.service mindxyz.service > /dev/null 2>&1
# The new release replaces the host's code too, so running terminals end here.
systemctl restart mindxyz-host.service
systemctl restart mindxyz.service

port="$(grep -E '^PORT=' "$CONFIG" | cut -d= -f2 | tr -d "'\"" || true)"
port="${port:-$PORT}"
say "Waiting for MindXYZ on 127.0.0.1:$port"
for _ in $(seq 1 30); do
  # Healthy means the server answers and reaches the workspace host.
  if "$NODE_BIN" -e "fetch('http://127.0.0.1:$port/api/health').then(r=>r.json()).then(h=>process.exit(h.workspace==='ok'?0:1),()=>process.exit(1))"; then
    say "MindXYZ is running (server $(systemctl is-active mindxyz.service), host $(systemctl is-active mindxyz-host.service))."
    cat << EOF

Next steps
  * Put HTTPS in front of it; the login cookie only works over HTTPS. Examples:
      $SCRIPT_DIR/Caddyfile.host   (Caddy, automatic certificates)
      $SCRIPT_DIR/nginx/mindxyz.conf
  * Logs:      journalctl -u mindxyz -u mindxyz-host -f
  * Settings:  $CONFIG (secrets; then: systemctl restart mindxyz, terminals keep running)
               $WSCONFIG (workspace; then: systemctl restart mindxyz-host, ends terminals)
  * Upgrade:   git pull && sudo $0
EOF
    exit 0
  fi
  sleep 1
done
journalctl -u mindxyz.service -u mindxyz-host.service -n 40 --no-pager >&2 || true
die "MindXYZ did not become healthy on port $port; see the log above"
