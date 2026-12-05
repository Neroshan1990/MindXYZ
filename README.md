# MindXYZ

Self-hosted web IDE for a remote server: file explorer, CodeMirror editor and real terminals in the browser, usable on desktop and mobile.

> **Status:** phases 1–10 built. Files, editor and terminals, plus search, quick open, task running, upload/download, git status and diffs, settings, an installable mobile-friendly app (PWA), and deployment with Docker Compose or systemd. Phase 8 added the groundwork for an AI agent: terminals separated from the server's secrets, a command runner with exit codes, a server-side key store and an audit log. Phase 9 made it an MCP server, so AI clients such as Claude Code can work in the workspace with scoped, revocable tokens. Phase 10 added the built-in agent: Claude working in the workspace from a panel in the IDE, with modes, approvals, undo and spending limits. A richer agent UI (phase 11) and long sessions and other model providers (phase 12) are next.

## Requirements

- Linux (or WSL2), Node.js ≥ 22 (developed on 26 LTS), pnpm ≥ 10
- `build-essential` and `python3` to compile `node-pty` during `pnpm install`
- `ripgrep` (`rg`) for search and quick open, `git` for status decorations, `tar` for folder downloads

## Development

```bash
pnpm install
pnpm hash-password        # prompts for a password, prints AUTH_PASSWORD_HASH='...'
mkdir -p ~/.config/mindxyz && cp .env.example ~/.config/mindxyz/dev.env
chmod 600 ~/.config/mindxyz/dev.env   # paste the hash line and a SESSION_SECRET into it
pnpm dev                  # server on :3000, Vite on :5173 (proxies /api and /ws)
```

Open http://localhost:5173 and log in. From WSL2, the Windows browser reaches it through localhost forwarding.

`pnpm dev` and `pnpm start` read settings from `~/.config/mindxyz/dev.env` (or the file in `MINDXYZ_ENV_FILE`). Keep it outside the workspace: anything the IDE can open, its terminals can read too. `WORKSPACE_ROOT` sets the folder the IDE can see; it defaults to the folder you run `pnpm` from. Development runs files and terminals in the server process, so terminals can read the server's secrets there; the deploy setups below separate them.

| Command                      | What it does                                           |
| ---------------------------- | ------------------------------------------------------ |
| `pnpm test`                  | Vitest across all packages                             |
| `pnpm test:e2e`              | Playwright browser tests against the build (see below) |
| `scripts/ci-local.sh`        | Every CI check, in order (`--docker` adds the image)   |
| `pnpm typecheck`             | `tsc` in each package and in `e2e/`                    |
| `pnpm lint` / `pnpm format`  | ESLint / Prettier                                      |
| `pnpm build`                 | Builds `packages/web/dist` and `packages/server/dist`  |
| `pnpm start`                 | Runs the built server, which also serves the web build |
| `pnpm hash-password`         | Prints an argon2id hash for `AUTH_PASSWORD_HASH`       |
| `pnpm -F @mindxyz/web icons` | Regenerates the PNG app icons in `packages/web/public` |

The service worker is only built into production builds (`pnpm build`); `pnpm dev` runs without one.

**Browser tests** (`e2e/`) start the built app the way deployments run it, as a server plus a separate workspace host, with a throwaway workspace in `$TMPDIR/mindxyz-e2e`. They cover login, editing and saving, resolving a save conflict in the diff view, comparing with the last commit, terminals, the command runner, live updates, API keys, logging out other devices and the phone layout. Run `pnpm build` first, and once `pnpm exec playwright install chromium` (on a bare Linux machine also `sudo pnpm exec playwright install-deps chromium`). **CI** (`.github/workflows/ci.yml`) runs format, typecheck, lint, unit and browser tests, shellcheck and a Docker image build on every push and pull request.

## Configuration

| Variable              | Default                       | Notes                                                                                   |
| --------------------- | ----------------------------- | --------------------------------------------------------------------------------------- |
| `WORKSPACE_ROOT`      | folder `pnpm` was run from    | All file access is confined to this folder, including through symlinks.                 |
| `AUTH_PASSWORD_HASH`  | none (required in prod)       | Changing it logs out every existing session.                                            |
| `SESSION_SECRET`      | random per start (dev)        | ≥ 32 characters, required in prod. Rotate it to invalidate all sessions.                |
| `HOST` / `PORT`       | `127.0.0.1` / `3000`          | Keep `127.0.0.1` behind a reverse proxy.                                                |
| `COOKIE_SECURE`       | `true` in production          | Secure, `__Host-` cookie; set `false` only for plain-HTTP testing.                      |
| `SHELL`               | `$SHELL`, else `/bin/bash`    | Shell for terminals, started as a login shell.                                          |
| `TERMINAL_IDLE_HOURS` | `24`                          | Terminals no browser has attached for this long are killed.                             |
| `MAX_TERMINALS`       | `20`                          | Limit on terminals running at once.                                                     |
| `MAX_UPLOAD_MB`       | `100`                         | Largest file accepted by upload.                                                        |
| `RG_PATH`             | `rg`                          | ripgrep binary used for search and quick open.                                          |
| `CODE_INDEX_DIR`      | `~/.local/state/mindxyz`      | Where the workspace host keeps the code index (SQLite, one file per workspace).         |
| `TRUST_PROXY`         | `loopback,uniquelocal` (prod) | Proxies allowed to set `X-Forwarded-For` for the login rate limit. `false` trusts none. |
| `HOST_SOCKET`         | unset                         | Unix socket of a separate workspace host (`dist/host.js`). Unset: one process.          |
| `DATA_DIR`            | `~/.local/state/mindxyz`      | Server state (mode 700): session generation, stored API keys, audit log.                |
| `LOGIN_RATE_LIMIT`    | `5`                           | Login attempts allowed per IP per minute.                                               |

The workspace host (`node dist/host.js`) reads `WORKSPACE_ROOT`, `HOST_SOCKET`, `SHELL`, `TERMINAL_IDLE_HOURS`, `MAX_TERMINALS`, `MAX_UPLOAD_MB`, `RG_PATH` and `CODE_INDEX_DIR`, and refuses to start if `SESSION_SECRET` or `AUTH_PASSWORD_HASH` is set: its terminals could read them.

## Deploy

The server refuses to start in production without `SESSION_SECRET` and `AUTH_PASSWORD_HASH`, and the login cookie only works over HTTPS. Both setups below put HTTPS in front.

Both also split MindXYZ in two, so the terminals cannot reach the secrets:

- **the server** (`dist/index.js`): login, the secrets, the web app. It never opens the workspace.
- **the workspace host** (`dist/host.js`): files, search, git and terminals, as an unprivileged user with no secrets. It listens only on a unix socket that the server proxies to after checking the session, and never receives the session cookie.

Restarting the server (a settings change, a crash) leaves the terminals running. Restarting the workspace host, which an upgrade does, ends them.

### Docker Compose (with Caddy for HTTPS)

Needs Docker with the compose plugin, and a domain whose DNS points at the server (ports 80 and 443 open). Caddy gets the certificate automatically. On Ubuntu that is `sudo apt-get install docker.io docker-compose-v2 docker-buildx`; without `docker-buildx`, builds fail with "buildx component is missing" (prefix the build with `DOCKER_BUILDKIT=0` to use the older builder instead).

The settings file holds the secrets, so keep it outside the workspace folder and outside this repository if the repository is inside the workspace:

```bash
mkdir -p ~/.config/mindxyz && chmod 700 ~/.config/mindxyz
export MINDXYZ_ENV_FILE=~/.config/mindxyz/mindxyz.env
cp deploy/.env.example "$MINDXYZ_ENV_FILE" && chmod 600 "$MINDXYZ_ENV_FILE"
sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET='$(openssl rand -base64 48)'|" "$MINDXYZ_ENV_FILE"
docker build -f deploy/Dockerfile -t mindxyz .
docker run --rm -it mindxyz node /app/dist/hash-password.js   # paste the line into the file
# set MINDXYZ_DOMAIN and WORKSPACE_DIR (a folder writable by uid 1000) in the file, then:
docker compose -f deploy/docker-compose.yml --env-file "$MINDXYZ_ENV_FILE" up -d
```

- Two containers run from one image. `mindxyz` (the server) gets the settings file and never mounts the workspace. `workspace` (files and terminals) mounts the workspace and `/home/node`, gets only the limits, and cannot see the server's processes. They share a socket on the `mindxyz-run` volume.
- Terminals run as the unprivileged `node` user (uid 1000). The image includes bash, git, ripgrep, Node with pnpm, and `build-essential` + `python3`. Add tools with `--build-arg EXTRA_PACKAGES="golang openjdk-17-jdk"`, or set it to `""` for a smaller image. The editor's language servers are in the image too (about 240 MB of its 1.4 GB); `--build-arg LANGUAGE_SERVERS=none` leaves them out (servers on `PATH` are still used). `scripts/docker-local.sh up` passes `LANGUAGE_SERVERS` from your environment.
- The workspace is a bind mount (`WORKSPACE_DIR`); the user's home (`/home/node`: shell history, dotfiles, `~/.ssh`, caches) is the `mindxyz-home` volume; the server's state is `mindxyz-data`. All survive upgrades.
- Upgrade: `git pull`, rebuild, then `up -d` as above (recreates both containers, ending terminals). Settings change: `up -d --no-deps --force-recreate mindxyz` (terminals keep running). Logs: `docker compose ... logs -f`.
- To try it locally, set `MINDXYZ_DOMAIN=localhost`: Caddy then uses its own certificate authority, so the browser warns about the certificate.

### Run locally with Docker + Caddy

[scripts/docker-local.sh](scripts/docker-local.sh) runs the same stack on your machine at `https://localhost`:

```bash
scripts/docker-local.sh up                # build the image, create the settings file on first run, start
scripts/docker-local.sh up --no-build     # start without rebuilding
scripts/docker-local.sh restart           # restart the server only; terminals keep running (--all: everything)
scripts/docker-local.sh rotate            # new session secret and password; signs everyone out
scripts/docker-local.sh check             # verify the terminals cannot reach the secrets
scripts/docker-local.sh logs -f           # also: status, down (volumes are kept)
scripts/docker-local.sh cert              # save Caddy's root CA and print how to trust it
```

- The first `up` asks for the login password (or reads `MINDXYZ_PASSWORD`, or generates one with `--random-password` into `~/.config/mindxyz/local-password.txt`, mode 600) and writes `~/.config/mindxyz/local.env` (mode 600) with `MINDXYZ_DOMAIN=localhost`, a generated `SESSION_SECRET` and the hash. It never overwrites an existing settings file, and refuses to create one inside the workspace.
- Earlier versions wrote `deploy/.env`, inside the repository and so readable from the IDE. The script moves it to `~/.config/mindxyz/local.env` automatically; then run `rotate`, since the old values may have been seen.
- `rotate` and `restart` recreate or restart only the server container, so terminals keep running.
- The workspace defaults to `~/projects` (choose with `--workspace DIR` on the first run). It is a bind mount: anything done in the IDE or its terminals changes those real files.
- Without `docker-buildx` the script falls back to the older builder by itself.
- The containers use `restart: unless-stopped`, so they come back whenever Docker starts, until you run `down`.
- On WSL, Windows browsers reach it at `https://localhost` too. `cert` prints a `certutil -user` command that trusts Caddy's CA for your Windows user only, which removes the certificate warning.

### systemd (bare metal)

```bash
sudo ./deploy/install.sh --install-deps
```

- Creates two unprivileged users (no sudo): `mindxyz`, which owns the workspace at `/srv/mindxyz/workspace` (change with `--workspace`) and runs the terminals, and `mindxyz-srv` (no shell), which runs the server.
- Installs two services: `mindxyz-host.service` (files and terminals, as `mindxyz`) and `mindxyz.service` (the server, as `mindxyz-srv`, with `ProtectProc=invisible`, a read-only system and no access to `/home`). They talk over `/run/mindxyz/host.sock` (mode 0660, group `mindxyz`).
- Uses the system Node.js if it is 22 or newer; otherwise downloads the official build into `/opt/mindxyz/node` and checks its SHA-256.
- Builds a release into `/opt/mindxyz/releases/<timestamp>`, points `/opt/mindxyz/current` at it, and keeps the last 3 for rollback. The app files are owned by root, so neither service user can change them.
- Asks for the login password once and writes `/etc/mindxyz/mindxyz.env` (the secrets; **0600 root:root**, read by systemd as root, so no user can read it) and `/etc/mindxyz/workspace.env` (workspace settings, no secrets). Re-running the script upgrades, never overwrites these files, and resets the secrets file to 0600 root:root every time. For unattended installs set `MINDXYZ_PASSWORD_HASH`.
- Bundles the editor's language servers (about 160 MB in the release); `--no-language-servers` leaves them out.
- Listens on `127.0.0.1:3000`. Put a reverse proxy in front: [deploy/Caddyfile.host](deploy/Caddyfile.host) or [deploy/nginx/mindxyz.conf](deploy/nginx/mindxyz.conf).
- Logs: `journalctl -u mindxyz -u mindxyz-host -f`. Upgrade: `git pull && sudo ./deploy/install.sh`. Roll back: point `/opt/mindxyz/current` at an older release and restart both services. Remove: `sudo ./deploy/install.sh --uninstall` (add `--purge` to also remove the config and both users; workspace folders are never deleted).
- `systemctl restart mindxyz` (after changing the secrets file) leaves terminals running; restarting `mindxyz-host`, or upgrading, ends them.

### Plain `node` (anything else)

```bash
pnpm build
NODE_ENV=production SESSION_SECRET="$(openssl rand -base64 48)" AUTH_PASSWORD_HASH='<hash>' pnpm start
```

`node packages/server/dist/hash-password.js` prints a hash without needing dev tools. This runs everything in one process, where terminals can read the secrets. To separate them, run `node dist/host.js` as another user with `WORKSPACE_ROOT` and `HOST_SOCKET`, and start the server with the same `HOST_SOCKET`, as the two setups above do.

## How it works

- **Auth:** one password, checked with argon2id. Login is rate-limited to 5 attempts per minute per IP. The session is a signed, HttpOnly, SameSite=Strict cookie that lasts 7 days, and a cookie claiming a later expiry is rejected. The only session state on the server is a generation number: _Settings → Log out other devices_ raises it, which invalidates every other cookie and closes their WebSockets, while this device gets a fresh cookie. Mutating requests need an `X-Requested-With` header and a same-origin `Origin`. WebSocket upgrades are checked for both the session and the Origin.
- **Files:** every path is resolved against `WORKSPACE_ROOT` and rejected if it escapes, including through symlinks and broken symlinks. Saves are atomic (temp file, then rename), keep file permissions, and write through in-workspace symlinks. Each save sends an etag (a SHA-256 of the content it was based on), and the server answers `409` if the file on disk differs, even when another tool kept its size and modification time. Saves to the same file are handled one at a time.
- **Live updates:** the browser tells the server which folders are on screen, and the server watches only those (not recursively, so `node_modules` costs nothing until opened). Changes made through the IDE itself (saves, renames, uploads, deletes, from any tab, device or tool) are announced to every open tab directly, whatever is watched. Open files without unsaved edits reload silently. Files with unsaved edits show a "changed on disk" banner with Compare, Reload and Overwrite. _Compare_ opens the diff view: the disk version in red, yours in green, with _Keep mine_ or _Use disk_ on each change; the text can also be edited before _Save result_. If the server runs out of file watchers (`fs.inotify.max_user_watches`, shared by every process of its user), the explorer says "Live updates paused" and re-reads what is on screen every 5 seconds instead. To raise the limit: `echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/60-inotify.conf && sudo sysctl --system`.
- **Editor:** CodeMirror 6 with syntax highlighting for common source and build files (package.json, pom.xml, build.gradle(.kts), Cargo.toml, pyproject.toml, go.mod, Makefile, Dockerfile, compose files, .env, CMakeLists.txt, …). Each language loads on demand. CRLF line endings are kept on save. Open tabs and expanded folders are restored on reload.
- **Terminals:** each one is a real PTY (`node-pty`) running a login shell, shown with xterm.js.
  - Terminals belong to the server, not the browser tab: they keep running when you close the page, and every device you log in from sees the same ones. Reconnecting replays the last ~256 KB of output. In the deploy setups they live in the workspace host, so they also survive restarts of the server.
  - Output is batched, and a shell is paused while a slow client catches up.
  - The shell's environment excludes the server's secrets, `NODE_ENV` and pnpm's variables.
  - Shortcuts: Ctrl+` opens or focuses a terminal. Ctrl+C copies when text is selected, otherwise it interrupts. Ctrl+Shift+C/V copy and paste. Right-click a folder → _Open in terminal_.
  - On touch devices a key bar adds Esc, Tab, sticky Ctrl/Alt, arrow keys and Paste. The layout also shrinks to stay above the on-screen keyboard.
- **Search:** ripgrep over the workspace, honouring `.gitignore` and skipping `.git`. Options for match case, whole word, regex and include/exclude globs (`src/**, !*.test.ts`). Results are grouped by file, and clicking one opens the file with the match selected. Searches you replace by typing are cancelled on the server.
- **Go to file (Ctrl+P):** fuzzy file finder ranked by file-name and word-boundary matches. `path:line[:col]` jumps to a line. In a terminal Ctrl+P stays the shell's history key.
- **Tasks (Ctrl+Shift+B):** detected from package.json scripts (using pnpm, yarn, bun or npm based on the lockfile), Makefile targets, Gradle (`./gradlew` if present), Maven, Cargo, Go, Python (uv, poetry or pip), Docker Compose and CMake, in the root and folders up to two levels deep. Picking one runs it in a new terminal in the right folder. Typing any other text runs it as a command.
- **Upload / download:** upload with the explorer button or menu, or drag files onto a folder. Existing files are only replaced after confirmation. Files download as-is and folders as `.tar.gz`. Images open as a preview; SVGs are served with a sandbox CSP so they cannot run scripts.
- **Git:** the top bar shows the branch, and the explorer marks files as modified, added, untracked, deleted, renamed or conflicted, with a dot on folders that contain changes. A workspace that is a folder of projects (like `~/projects`) gets the same for each top-level folder that is a repository. Status refreshes on file changes and every 15 seconds, so commits made in the terminal show up. The **±** button in the editor toolbar, or _Compare with last commit_ in a changed file's menu, shows the editor's text against the last commit, unsaved edits included.
- **Command runner (`POST /api/exec`):** runs one command to completion for tools and the agent: `{ "command": "pnpm test", "cwd": "app", "timeoutSec": 120 }` returns the exit code and the output without color codes, keeping the start and end of long output. The command runs in a terminal tab everyone sees (titled `▶ command`), as the terminal user; closing that tab stops it.
- **Settings (Ctrl+,):** theme (system, light or dark), editor and terminal font sizes, tab size, word wrap and hidden files, stored per browser. Also on the server:
  - **API keys** (the agent uses `ANTHROPIC_API_KEY`): stored in `DATA_DIR/secrets.json` (mode 600), out of the terminal user's reach in the deploy setups. The browser can add, replace and remove them but only ever sees the name and last four characters.
  - **Recent activity:** the audit log, `DATA_DIR/audit.jsonl` (mode 600, rotated at 10 MB). Every change made through the IDE is recorded, failed ones too: saves, renames, deletes, uploads, commands run, key changes and logins, with what was changed (paths, the command) but never file contents, key values or passwords. Reads are not logged. In the deploy setups it is written by the server, so terminals cannot alter it. Keystrokes typed into terminals are not recorded.
- **Phones and tablets:** under 768px wide the IDE shows one view at a time (Files, Editor, Terminal, Search, Agent) with a bottom bar. Long-press opens context menus. The phone's Back button closes the open dialog, menu or palette first, then returns to the previous view, then leaves the app. In a terminal, swipe to scroll; _Select_ on the key bar shows the output as plain text you can select and copy (touch browsers cannot select inside the terminal itself).
- **Install as an app (PWA):** over HTTPS (or on `localhost`), use the browser's _Install app_ or _Add to Home Screen_. A service worker caches the app shell only: HTML, JS, CSS and icons. API responses, file contents and terminal traffic never touch the cache. Page loads try the network first (for 4 seconds) and fall back to the cached shell, which then shows "Can't reach the server" with a retry button. After a deploy, open pages offer a _Reload_ instead of reloading on their own, so unsaved edits are not lost.
- **Caching:** files under `/assets/` have content hashes in their names and are cached for a year. `index.html`, `sw.js` and the manifest are always revalidated. Library code (React, CodeMirror, xterm) is in separate chunks that stay cached across app updates, and each editor language loads only when needed.

## Connect an AI client (MCP)

MindXYZ is an MCP server at `/mcp` (Streamable HTTP, stateless), so AI clients such as Claude Code can work in the workspace. In **Settings → AI clients (MCP)**, create an access token. Give it a name, choose what it may do, and set an expiry (90 days by default). The token is shown once, with commands ready to paste:

```bash
# Claude Code
claude mcp add --transport http mindxyz https://ide.example.com/mcp \
  --header "Authorization: Bearer mxt_..."
```

Claude Desktop and other clients that only start local programs use the bridge, one self-contained file that needs only Node.js: download it from `https://ide.example.com/mindxyz-mcp.cjs` (also linked in Settings) and point the client at it:

```json
{
  "mcpServers": {
    "mindxyz": {
      "command": "node",
      "args": ["/path/to/mindxyz-mcp.cjs"],
      "env": { "MINDXYZ_URL": "https://ide.example.com", "MINDXYZ_TOKEN": "mxt_..." }
    }
  }
}
```

| Scope        | Tools                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Read         | `list_files`, `read_file` (numbered lines, pages, etag), `find_files`, `search_text`, `git_status`, `git_diff`                 |
| Read (code)  | `repo_map`, `outline`, `find_symbol`, `read_symbol`, `find_references`, `call_hierarchy`, `impact`: see _Code index_ below     |
| Edit         | `write_file` (replacing needs the etag from `read_file`), `edit_file` (exact, unique match), `create_folder`, `move`, `delete` |
| Run commands | `run_command`: a shell command in a visible, stoppable terminal; returns exit code and output                                  |
| Show in IDE  | `open_in_editor`: opens a file at a line in your MindXYZ tabs                                                                  |

- **What tokens can do:** a token only works at `/mcp`, only for its scopes, and stops working at once when revoked. Only its SHA-256 is stored, in `DATA_DIR/tokens.json` (mode 600). Browser cookies are not accepted at `/mcp`, and requests from another site's page (a foreign `Origin`) are refused.
- **The audit log:** every tool call is in Settings → Recent activity, with the token's name: the paths, the command and the result, but never file contents.
- **Your open editor:** edits made by a client appear in open editors right away. If you have unsaved changes, you get the conflict banner and the diff, and nothing is overwritten.
- **"Run commands" equals shell access** as the terminal user. Give it only to clients you would give a terminal.
- **Not yet supported:** OAuth, which claude.ai custom connectors need, is a later phase.

### Code index and graph

The code tools let a client find its way around code without reading whole files. The workspace host parses source files with the same parsers as the editor (TypeScript, JavaScript, Python, Go, Rust, Java, C/C++, and Markdown headings) into outlines, plus what each file imports and what each function calls. Files are only parsed, never run, so these are read tools, safe in Plan mode and for read-only tokens.

- `repo_map(path?)`: each source file under a folder with its top-level definitions and their members. A start in an unfamiliar folder; it stops at about 12,000 characters (`maxChars`), so ask for a subfolder to see more.
- `outline(path)`: one file's classes, functions, methods, types and fields with their line ranges.
- `find_symbol(name)`: where a name is defined, exact names first; `Class.method` looks inside one class.
- `read_symbol(path, name)`: one definition's source with line numbers and the file's etag, instead of the whole file.
- `find_references(name)`: where a name is called or imported, with the definition each call is in.
- `call_hierarchy(path, name, direction, depth)`: who calls a definition, or what it calls, up to 3 levels.
- `impact(path, name?)`: before a change, the files that import the file, the callers of the definition, and the test files among them.

**Calls are matched by name, not by type.** `obj.save()` counts as a call of every `save`, so the graph can list unrelated uses of a common name; the tools say so in their answers. Exact references, types and errors need language servers: the editor has them now (below), the agent's tools get them next. Imports are resolved to workspace files: relative paths, workspace packages by their `package.json` name, Python modules, Go packages under a `go.mod`, Rust `crate::`/`super::`/`mod`, Java packages and C/C++ includes; libraries outside the workspace are left unresolved.

The index follows `.gitignore` (inside git repositories) and leaves out files over 1 MB and minified files. It is kept in a SQLite file per workspace in the terminal user's state folder (`~/.local/state/mindxyz/code-*.sqlite`, mode 600; `CODE_INDEX_DIR` to move it), never in the workspace, so after a restart it re-reads only files whose size or time changed, and re-parses those whose content hash changed. A new file shows up within about 10 seconds. A query on a very large workspace stops after 20 seconds and says so; the next one carries on from where it got to. A rule written for `read_file`, such as `deny read_file(secrets/**)`, also covers `outline` and `read_symbol`.

**Settings → Code intelligence** chooses how much memory and CPU this may use, with five profiles:

| Profile            | Runs                                              | Extra memory, typical to worst | Needs about |
| ------------------ | ------------------------------------------------- | ------------------------------ | ----------- |
| Off                | Nothing; the code routes and tools say it is off  | none                           | any         |
| Lite               | The code graph                                    | 30 MB–120 MB                   | 1 GB        |
| Balanced (default) | Graph + servers for TypeScript, Python, web files | 755 MB–2.6 GB                  | 4 GB        |
| Performance        | All languages, precise index when idle            | 2.2 GB–10 GB                   | 16 GB       |
| Maximum            | Everything warm, re-index on every save           | 2.7 GB–12 GB                   | 16 GB       |

The sizes count **server processes**: web files run one per file type (JSON, CSS, HTML, YAML, Dockerfile), so _servers at once_ (up to 12; Maximum runs all 11) counts each. Typical figures for TypeScript, Python, web files and Bash were measured on the MindXYZ repository with every server running (TypeScript 480 MB, Pyright 140, HTML 130, Bash 120, CSS 105, YAML 95, JSON 70, Dockerfile 70: 1.2 GB in all); worst cases are estimates for large projects, and Go, Rust and C/C++ (not bundled) are estimates throughout. Rust and C/C++, at up to 3 GB each, are what make Performance and Maximum need 16 GB. In Settings the sizes count only the servers installed on that machine, since a language without one stays on the code graph: with the bundled servers and no Go, Rust or C/C++, Performance and Maximum need about 8 GB.

Editing any value under **Advanced** makes it Custom. Every control says what its value gives and what it costs, the selected profile's drawbacks are listed, and the selection is checked against the machine the workspace runs on (memory, or the container's limit, CPUs, and which language servers are installed): a worst case over half the memory warns, over three quarters is a danger that Save asks to confirm, and profiles that need more memory than the machine has are greyed out. "Needs about" is the memory whose three quarters holds the worst case. The engine, languages, servers at once, memory cap, idle stop, CPU priority and code execution apply to the language servers below; when servers start (they start on first use for now), precise indexing and errors for the agent are kept and apply when those arrive. The settings are kept by the server (`DATA_DIR/code-intel.json`, mode 600) and sent to the workspace host when the server starts and on every change (again and again until the host answers); the host keeps a copy for its own restarts, but never with "Let MindXYZ run project code" on, which only the server can turn on.

### Language servers in the editor

With the engine set to language servers (Balanced and up), files get errors as you type, hover docs, completion and signature help from a language server, for the languages selected in Settings:

| Settings language | Files                                          | Server (installed with MindXYZ)                        |
| ----------------- | ---------------------------------------------- | ------------------------------------------------------ |
| TypeScript/JS     | .ts .tsx .js .jsx .mts .cts .mjs .cjs          | typescript-language-server with TypeScript 6           |
| Python            | .py .pyi                                       | Pyright                                                |
| Web files         | .json .css .scss .less .html .yaml, Dockerfile | VS Code's JSON, CSS and HTML servers, YAML, Dockerfile |
| Bash              | .sh .bash, .bashrc                             | bash-language-server                                   |

The toolbar shows the server's state (_starting_, _ready_, _paused_ when stopped to save memory); hover over it for details (the TypeScript version, which Python) and its memory. The **ƒ** button (Code actions) opens the commands below, which is how you reach them on a phone:

- **Go to definition** (F12, or Ctrl/Cmd+click): opens the other file in its tab.
- **Find references** (Shift+F12): listed in the Search view, grouped by file with each line; click one to go there. **Close** brings back your search.
- **Rename symbol** (F2): renamed everywhere the server finds it. Files that are not open are opened in new tabs. **Nothing is saved:** the changed tabs are marked unsaved for you to review and save.
- **Quick fix** (Ctrl+.): the server's fixes for the problem at the cursor, such as adding a missing import. Fixes that would need the server to run a command are not offered.
- **Format document** (Shift+Alt+F).

- **Where they run:** in the workspace host, as the terminal user, with the terminals' environment (no secrets). The host is each server's only client: every tab and device shares one server per language and project (the nearest folder with `.git`, else the top-level folder), and the server holds the copy of the file of whichever tab last edited or asked. Locations outside the workspace are left out of answers; servers can't write files (edits reach files only through the editor).
- **Cost limits from Settings:** a server starts when a file first needs it, stops after the idle time, stops the least recently used one beyond _servers at once_, and is restarted above the memory cap (TypeScript also gets the cap as its heap limit). Servers run at low CPU priority unless set to normal. A crashed server restarts on its own with the files that were open; after 3 crashes in 5 minutes it stays off until the settings change.
- **Safe mode and trust:** some language servers can run a project's code: tsserver loads plugins named in `tsconfig.json` and the project's own TypeScript, and Pyright runs a Python interpreter to find installed packages. By default every project runs in **safe mode**: MindXYZ's own TypeScript (6.x), which loads no project plugins, no automatic `@types` downloads, and the system's `python3` (Pyright removes the project folder from its import path first). With _Let MindXYZ run project code_ on in Settings, a TypeScript or Python project can be trusted from the banner in its files (**Trust project**); its server then uses the project's own TypeScript and plugins, or its `.venv`/`venv` interpreter. The other servers never run project code, so they have nothing to trust. JSON and YAML schemas named by a URL are not downloaded (the servers ask the host, which refuses), and YAML's schema catalogue is off: opening a file never makes the workspace fetch a web address written in it. Trust is kept by the server (`DATA_DIR/code-trust.json`, mode 600, `PUT /api/code/trust`), never by the workspace host, so a terminal cannot grant it. TypeScript 7 projects (a native compiler without `tsserver`) use MindXYZ's TypeScript either way.
- **Installed with MindXYZ:** the servers above come with the server's packages (about 160 MB: Pyright, TypeScript, and the TypeScript 4.9 the HTML server uses for scripts are most of it); nothing is downloaded at run time. If one is missing, the same program on `PATH` is used. Leave them out with `--build-arg LANGUAGE_SERVERS=none` (Docker) or `install.sh --no-language-servers`; `deploy/prune-language-servers.mjs` removes them and every package only they use.
- **TypeScript needs a project:** references and rename cover the files TypeScript knows: with a `tsconfig.json` (or `jsconfig.json`), every file it includes; without one, only open files and what they import.

### Function flow

See how your app runs, start to end: which of your functions it calls, in what order, how often and for how long. Open it with the **Function flow** button in the top bar.

- **Record:** type a command (or pick a detected task) and a folder, then **Record**. It runs in a terminal like any other, with a tracer loaded into every Node.js and Python process it starts (child processes too). A script is recorded until it ends; a server until you press **Stop** (or 30 minutes).
  - **Node.js:** call counts are exact. The timeline is sampled every 0.2 ms, so a function quicker than that has its count but no time. Its caller then comes from the code graph (a call to it written in a function that also ran), drawn dotted. Code in packages shows as one box per package.
  - **Python:** every call and return of the workspace's own functions, exact. Python 3.12+ uses `sys.monitoring`, so library code runs at full speed; older Pythons use `sys.setprofile`, which can slow the app 2–5×. Calls into libraries are not shown.
- **Graph:** your functions as boxes, calls as arrows, left to right from the entry and top to bottom in the order they were first called. Each box has its file, line and call count; arrows have counts, and a ↻ marks recursion. Colours stand for files (the eight first called; the rest, libraries and the runtime are grey). Drag to pan, wheel or pinch to zoom.
- **Timeline:** one band per process (and Python thread), calls stacked by depth, under the graph. Hover a bar for its times; Ctrl/⌘+wheel zooms, drag pans.
- **Tree:** the same as an indented list with calls, total and self time; phones start on it.
- **Details:** click a box, bar or row: where the function is (**Open** goes to the line), its numbers, who called it and what it called.
- **Possible flow:** in the editor, **⇶** (Show call flow) draws what the function at the cursor may call, from the code graph, without running anything (dashed arrows, matched by name).
- **Trust:** recording runs the project's code, so it needs _Let MindXYZ run project code_ on (Settings → Code intelligence → Advanced) and the project trusted, the same rule as language servers; the Flow tab offers both.
- **Privacy:** only function names, files, lines, counts and times are recorded, never arguments, return values or variables. Recordings are kept in the terminal user's state folder (`~/.local/state/mindxyz/flows`, mode 600), never in the workspace; the last 20 (at most 200 MB) are kept.

## The agent

The **Agent** panel (✦ in the activity bar, or _Agent_ in the phone's bottom bar) is Claude (or Gemini, or a model behind an OpenAI-compatible server) working in your workspace. It runs on the server, with the same tools as MCP clients (including the code index), and keeps going if you close the browser. Your API key is never sent to the browser.

1. **Setup:** add `ANTHROPIC_API_KEY` in Settings → API keys. Limits, rules and the default model and effort are in Settings → Agent. The defaults are Claude Opus 5.5, `medium` effort and Manual mode.
2. **Use:** write a message and send it (Ctrl+Enter). You see its progress notes, each tool call and the reply as they arrive. **Stop** ends the run at any point, a command it started included.
   - **Model and effort** are chosen per conversation, above the message box: Opus 5.5 ($4 / $20 per million input / output tokens) or Sonnet 5.5 ($2 / $10), and effort from Low to Max. A new conversation starts with the Settings default. A change applies from the next message and is locked while the agent works. Switching in the middle of a conversation is allowed, but the prompt cache starts over, so that message costs more. Going from Opus to Sonnet also leaves Opus's earlier reasoning out of Sonnet's replies; the conversation itself is kept.
   - **Other providers:** Settings → Agent → _Other providers_ adds models from **Google Gemini** (key `GEMINI_API_KEY`; Gemini 4 Hydrogen and Gemini 3.8 Flash are listed, with list prices as of 2026-11-30) and from any server that speaks OpenAI's Chat Completions: **OpenAI** (`OPENAI_API_KEY`), or **Ollama** and **LM Studio** on your own machine (no key; presets for their addresses; _Load models_ fills in what the server has). Each model has its prices per million tokens, for the estimates and limits, and its context window. They appear in the model picker grouped by provider; one without its key is marked _needs key_. What you share with the agent (files it reads, command output) goes to the provider you pick. Differences from Claude: no summarizing of long conversations (the whole conversation is sent each time), and effort maps to Gemini's thinking level or, if you tick _Send effort_, OpenAI's `reasoning_effort`. Switching provider mid-conversation is allowed: the new model gets the messages and tool results, not the earlier model's reasoning. With Docker, a model server on the same computer is at `http://host.docker.internal:11434/v1` (Ollama) or `:1234/v1` (LM Studio).
   - **Conversations:** pick one next to the panel's title, start one with **New**, and rename or delete it from **⋯**. A conversation keeps the tools and instructions it started with, because changing them part-way would void the prompt cache and the model's earlier reasoning; one started before the code tools came keeps the tools it had, so start a new one to use them.
   - **On a phone** the buttons are finger-sized, and while the keyboard is open the model, effort and mode pickers step aside so the message box and Send keep their room.
3. **Replies** are formatted: headings, lists, tables, and code blocks in the editor's colors with a **Copy** button (**Copy reply** copies the whole reply as Markdown). A file path in a reply, like `src/app.ts:42`, opens that file at that line. Web links open in a new tab; other kinds of links are shown as text, and images in replies are never loaded, so text the agent read can't make your browser contact another site on its own.

| Mode      | Reads and searches | File changes, Show in IDE | Commands      |
| --------- | ------------------ | ------------------------- | ------------- |
| Plan      | runs               | refused                   | refused       |
| Manual    | runs               | asks you                  | asks you      |
| Auto-edit | runs               | runs                      | asks you      |
| Auto      | runs               | runs                      | runs (opt-in) |

- **Approvals:** a call that asks shows what it will do and whether it can be undone. File writes and edits show a diff of the file as it is now: removed and added lines with line numbers and a few lines around them, worked out with the same replacement the edit will make. Long changes show their first 400 lines, and the diff box scrolls on its own on a phone. The approval buttons stay in view while you scroll through a long change. You choose **Approve**, **Approve always** (adds an allow rule for exactly that path or command) or **Deny**. The model is told about a denial and continues without it. Auto mode has to be turned on in Settings → Agent first.
- **Undo:** before each file change, the files it touches are saved on the server (`DATA_DIR/agent`). **Undo** on the change puts them back. If you edited a file after the agent did, Undo says so and leaves it alone unless you confirm. **⋯ → File changes** lists every change of the conversation, grouped by the message that led to it: **Preview undo** shows the diff of what Undo would do, and **Rewind to before this** undoes every change from that message on, newest first (it stops at a file you edited since, and asks). The conversation itself is kept; at your next message the agent is told which files are back as they were. Binary files, files over 5 MB and folders over 2000 files or 50 MB can't be saved, so changing them always asks, even in Auto mode. **Commands can't be undone.**
- **Rules** (Settings → Agent): `allow`, `ask` or `deny` plus a pattern such as `run_command(git status*)`, `write_file(docs/**)` or `delete`. Deny beats ask, ask beats allow, and allow beats the mode. Allow rules never match commands that chain, pipe, redirect or substitute (`;`, `&&`, `|`, `>`, `$(…)`); deny and ask rules are checked against each part of them. Rules are guardrails, not security (see below).
- **Limits:** per run (one message, until the agent stops): 40 model requests, 4M tokens and $2. Per day across all sessions: $10. A run that reaches a limit stops and says which one. Costs are estimates from list prices (Opus 5.5: $4 / $20 per million input / output tokens, $0.20 for cached input), shown under the message box. The Anthropic console has the real bill.
- **Long conversations:** once a request reaches 150,000 tokens (Settings → Agent → _Summarize at_, 50,000 to 900,000), Claude summarizes the earlier conversation on the server and goes on from the summary (the API's compaction). The transcript marks the spot, with the summary behind **Show summary**. Requests after it cost less; details from before it can be lost. Turned off, a conversation can grow to the model's 1M-token window, and every request pays for all of it. The summarizing step is billed; the cost estimates include it.
- **Cost meter:** click the cost line under the message box to see the run's cost, requests and tokens against their limits, today's spending against the daily limit, and how full the context is (the latest request's size, against the model's 1M-token window). Bars turn amber from 80% and red at the limit, with the state written out. Below that: what the conversation has cost, split into input, cache writes, cache reads and output. Settings → Agent shows spending per day for the last 30 days, with a table view.
- **Sessions:** each is an append-only file, `DATA_DIR/agent/sessions/<id>.jsonl` (mode 600), holding what was sent to the model and what the panel shows. If MindXYZ restarts during a run, the run is marked interrupted and the session can continue.
- **How it calls Claude:** streaming Messages API with adaptive thinking (its progress notes are shown, its reasoning is not), prompt caching, and server-side fallback when a safety classifier declines. The system prompt and tool list never change during a session, and history is only ever appended to. Mode changes reach the model as system messages.

## Layout

Architecture, flow diagrams, protocol, security model and the test inventory: [docs/architecture.html](docs/architecture.html).

```
packages/shared   WebSocket protocol and API request schemas (zod), shared types
packages/server   Fastify server (auth, proxy, tokens, tool registry, /mcp, the agent in src/agent)
                  and workspace host (fs,
                  search, git, WebSocket hub, directory watcher, PTY manager); dist/index.js,
                  dist/host.js and the MCP stdio bridge dist/mcp-stdio.cjs
packages/web      Vite + React client (explorer, editor, terminals, mobile layout)
```

## Security notes

- **Logging in means having a shell** on the server (or in the container), as the service's user. The terminal is deliberately not sandboxed: the workspace boundary applies to the file API, not to shell commands. Use a strong password, and run MindXYZ as an unprivileged user, as both deploy setups do.
- **HTTPS only.** The session cookie is `Secure` in production and will not be sent over plain HTTP. Never set `COOKIE_SECURE=false` on a reachable server.
- **Terminals cannot reach the server's secrets in the deploy setups.** The secrets live only in the server process, which runs as another user (systemd) or in another container (Docker), and its settings file is unreadable to the terminal user (0600 root:root, or outside the workspace). So code a terminal runs, such as an npm install script, a build tool or later an AI agent, cannot read `SESSION_SECRET` or `AUTH_PASSWORD_HASH` from `/proc` or a file, and cannot use a file-path race to make the server read them. `scripts/docker-local.sh check` verifies this on the local stack. In development (one process) they are not separated.
- **It is still a shell.** Separating the secrets protects the login; it does not make MindXYZ suitable for giving people a restricted account, because the terminal user can do anything that user can do.
- **Put another lock in front if it is reachable from the internet:** a VPN such as Tailscale or WireGuard, or an identity proxy such as Cloudflare Access, adds a second factor before anyone sees the login page. Login attempts are limited to 5 per minute per IP; behind a proxy, keep `TRUST_PROXY` at its default so clients cannot fake their address.
- **Docker socket:** do not mount `/var/run/docker.sock` into the container. It would give every terminal root on the host.

### Safety model for AI clients and the agent

MCP clients and the built-in agent read files, edit them and run commands through one tool registry, which uses the same routes as the browser. Token scopes decide which tools a client gets at all; the agent's mode and rules decide which of its calls run, ask or are refused. What actually limits what they can do, and what does not:

- **Real boundaries:** commands run as the terminal user, in the workspace host, which cannot read the server's secrets, the stored API keys, the agent's sessions or the audit log (deploy setups only). Every change goes through the file routes (etag-checked, announced to open editors) or the command runner (visible as a terminal tab, stoppable), and lands in the audit log, with the token's name or the agent's session.
- **Not boundaries:** allow and deny rules are **guardrails** against mistakes, not security. Matching command text is easy to get around: `sh -c`, aliases, scripts, `git -C . push`, or a program that does the same thing. Treat any mode that runs commands without asking (Auto, or allow rules for commands) as running arbitrary code as the terminal user.
- **What to rely on instead:** approval before commands (Manual and Auto-edit), undo for file changes, the spending and request limits, and Stop.
- **Prompt injection:** a file, a command's output or a web page fetched by a command can contain instructions aimed at the model. The agent is told to treat tool output as data, but that is not a guarantee: keep commands on approval unless you trust everything the agent might read.

## License

Apache License 2.0, see [LICENSE](LICENSE).
