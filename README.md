# anpan-os

A lightweight self-hosted home server dashboard built with **Bun**, **ElysiaJS**, and **React**.

Manage Docker Compose stacks, browse files, monitor system resources, and install apps from community stores — all from a single web UI with no external dependencies beyond Docker and Bun.

---

## Screenshots

| Dashboard | File Manager |
|-----------|-------------|
| ![Dashboard](screenshoots/showcase01.png) | ![File Manager](screenshoots/showcase02.png) |

| New Stack | Stack Actions |
|-----------|--------------|
| ![New Stack](screenshoots/showcase03.png) | ![Stack Actions](screenshoots/showcase04.png) |

---

## Features

### Docker & Stacks
- **Compose dashboard** — install, start, stop, restart, and delete stacks
- **Guided Compose Editor** — Monaco-based YAML editor with syntax highlighting, starter templates, and in-place editing
- **Installs that finish without you** — installs, deploys, updates and migrations run as server jobs: close the tab and they carry on, and the **Jobs** menu in the top bar shows them and their logs again
- **Checked before it starts** — the compose file, `.env` and tile settings are saved before the first start; a port another app or container already uses stops the install before anything runs; a failed install removes its stack folder, its containers, the empty data folders it made and its record (named volumes stay); if Docker cannot remove the containers, the folder and record are kept so that deleting the stack from the dashboard cleans up
- **Links by host** — an app's tile can open a different URL depending on how anpan-os was opened: for example `http://192.168.1.10:8096/` from the LAN IP and `https://jellyfin.example.com/` when anpan-os is opened at `anpan.example.com` through a reverse proxy. Set them under **Edit → App Config → Links by host**. With no link for the host, a blank address means "this host plus the app's port", except on a proxied domain, where that would open anpan-os itself, so the tile shows no link there
- **Live container logs** — per-tab streaming log viewer for running containers
- **Pull & update** — one-click image pull and stack redeploy, or update every outdated stack in one job
- **Compose source doctor** — reports which compose file each container was actually created from, flagging stacks left anchored to a foreign or deleted path
- **Compose repair** — re-anchors a drifted stack onto the managed compose folder, refusing when doing so would delete a running service the compose file does not define

### Backups
- **Back up now** — the system (settings, your account, API keys, every app's tile settings) and each app's stack folder and its data under the data root, into one folder per backup in `[backups] folder` (by default `<runtime dir>/backups`; a mounted drive or share works). When two apps use one folder under the data root, each takes only its own folders in it, so restoring one never touches the other's data. Media libraries and other folders an app mounts from outside the data root, and named Docker volumes, are not included, and the backup's log names them
- **Consistent copies** — an app is stopped while its data is copied and started again after; switch on **Copy while running** per app to keep it up instead, at the risk that a database written during the copy does not restore
- **Restore** — pick the system and any apps from a backup. Each app is stopped and its folders are replaced by the backup's; what was there is kept until the restore succeeds and put back if it fails. The system part is staged and applied when anpan-os restarts (**Restart now** on the Backups page)
- **Download and upload** — download a backup as one `.tar` to keep it elsewhere, and upload one (from this machine or another) to restore from it. App data goes back under the same data root it was taken from

### App Store
- **Browse remote apps** — search and install apps from any CasaOS-compatible GitHub repository. `$AppID`, `$PUID`, `$PGID` and `$TZ` are filled in, and `/DATA/AppData` volumes go to your configured data folder
- **Repo manager** — add, enable/disable, and refresh multiple app sources
- **External bookmarks** — pin arbitrary web app links on the dashboard alongside managed stacks

### File Manager
- Browse, upload, download, rename, and delete files on the host. Clicking works as in Explorer and Finder: a click selects an entry, a double-click (or Enter) opens it, Ctrl/Cmd+click adds or removes one, Shift+click selects a range (Ctrl+Shift+click adds it), and a click on empty space clears the selection. On a touch screen a tap opens the entry and its checkbox selects it. Right-clicking a checked entry keeps the selection; right-clicking any other selects only it
- **Rename and batch rename** — Rename… (or F2) opens a dialog with the name before the extension selected; with several entries checked it renames them all by rules that combine: find and replace (text or regular expression), prefix and suffix, numbering, letter case and the extension, with a live preview that marks clashing or invalid names. A rename never replaces an existing entry. A batch is checked in full before anything is renamed (a swap of two names is refused, not done through temporary names); if a rename fails while it runs, the ones done are renamed back where possible and the dialog lists what became of each. A batch cut short by the service stopping is not resumed or undone
- **Context menu** — an icon row at the top (Cut, Copy, Rename, Delete, and Paste into the folder when it is opened on one folder; otherwise the list offers **Paste Here**, into the folder you are in), then the rest grouped by topic: Open and Download, then Organize, Copy Path, Archive, Music and Convert / Tags as submenus holding only what applies to the entries, then Share, Permissions and Info (which can work out a folder's size)
- Copy / cut / paste across directories, or **Copy to… / Move to…** from the context menu's Organize group: a folder browser that works like the Files page (back, forward, up, breadcrumbs or a typed path, a filter, bookmarks and drives, new folder) picks the destination, and the copy or move runs like a paste. The same browser picks folders for Extract to…, artwork for the ID3 editor and a service's volume host path
- **Wrap in new folder…** — makes a new folder beside the selected entries and moves them into it, with a suggested name (the words their names share, or a single file's name) that is never one already in the folder
- **Copy Path** — the full path, the name, or the name without its extension of each selected entry, one per line
- The last 30 folders opened show at once when you come back to them, and are read again in the background; big folders are listed with their entries stat'd 32 at a time and only the rows on screen laid out
- **Compress to zip and extract** — compress a selection to `<name>.zip` (`Archive.zip` for several items), and extract `.zip`, `.tar`, `.tar.gz` and `.tgz` here or to another folder. Both run as server jobs, followed in the Jobs menu, so a large archive does not time out behind a reverse proxy. Nothing existing is replaced: a taken name becomes `name (2)`. Extraction checks the archive first and refuses entries that would land outside the folder, more than 100,000 entries, more than `files.extract_max_gb` (10 GB by default) or the free space, and password-protected archives; links that lead out of the folder are dropped. A `.tar` or `.tar.gz` is read into memory to extract, so one larger than a quarter of the machine's memory (at most 1 GB) is refused. Compressing skips symbolic links rather than following them
- File info panel with metadata and recursive folder size
- Guided `chmod` / `chown` UI with human-readable permission display

### System & Security
- **System monitor** — CPU, memory, disk, and network stats in the sidebar
- **Port scanner** — scan host ports to identify listening services
- **Samba management** — add, edit, and remove Samba shares; SQLite-backed source of truth
- **Passkeys** — sign in with a fingerprint, face or security key. Add one per device and a spare; each can be renamed or removed, and the list shows where each works and when it was last used
- **Two-factor sign-in** — after the password, a 6-digit code from an authenticator app, with 10 one-time recovery codes for a lost phone. Signing in with a passkey does not ask for it. Adding a passkey or changing two-factor sign-in asks for your password again, unless you signed in moments ago. Locked out of both? `sudo anpan-os --reset-user` starts the account over
- **Auth** — JWT session login; bcrypt password storage; in-app password change
- **OpenID Connect sign-in** — sign in through any OpenID Connect (OIDC) provider, such as Pocket ID, Authelia, Authentik or Keycloak, once your identity there is linked to your account. See [Authentication settings](#authentication-settings)
- **Server settings** — how people sign in, changed in the browser without a restart: password everywhere or only on the local network, passkeys, requiring two-factor sign-in, OpenID Connect. See [Authentication settings](#authentication-settings)
- **Login screen** — a title, logo and background image of your own on the sign-in, setup and passkey screens, and in the browser tab, so two machines are told apart. A theme switcher sits in the corner of those screens. See [Login screen](#login-screen)
- **Wallpaper** — a personal picture behind Home, Files and the App Store, with a veil over it and see-through panels, each page switched on or off. See [Wallpaper](#wallpaper)
- **Account page** — avatar, password, two-factor sign-in, passkeys, Docker Hub sign-in and API keys in one place, opened from your name in the top bar
- **API keys** — scoped Bearer tokens so scripts and AI agents can manage stacks through anpan-os, with an OpenAPI description of every route. See [API access](#api-access)
- **MCP for AI agents** — Claude Code and other MCP clients manage apps through anpan-os at `/api/mcp`, with tools limited by the API key's scope. See [MCP access](#mcp-access)
- **Terminal** — a shell in the browser, behind the system's own login. See [Terminal](#terminal)
- **HTTPS** — optional TLS via cert/key paths in config
- **Doctor dialog** — dependency checker for required system binaries

### Developer
- **Type-safe API** — Eden Treaty client with full end-to-end type inference
- **CasaOS compatible** — reads `x-casaos` metadata from existing app definitions

---

## Requirements

- [Bun](https://bun.sh) ≥ 1.5.0 — only to build from source (`install-local.sh`, `bun run build`). The build compiles your own platform ahead of time (Bun 1.5's AOT compiler: faster start, less memory at idle) and bundles the other targets with the runtime. The release binaries carry their own runtime and need no Bun.
- Docker with the Compose plugin (`docker compose`)
- **Must run as root (`sudo`)** — required for Docker management, full filesystem access, and CasaOS migration
- Linux (systemd) or macOS 11+ (launchd), on x86-64 or arm64 — including Apple Silicon

---

## Platform support

anpan-os runs as a root service on Linux and macOS. Most features are identical; the
differences below are the ones where the two systems genuinely diverge.

| Feature | Linux | macOS |
| --- | --- | --- |
| Docker / Compose stacks | ✅ Docker Engine | ✅ Docker Desktop, OrbStack, Colima or Rancher Desktop — the socket is discovered, not assumed |
| File manager, ports, system stats | ✅ | ✅ |
| Reboot / shutdown | ✅ `systemctl` | ✅ `shutdown` |
| Self-update | ✅ | ✅ |
| Samba shares | ✅ | ⚠️ Requires `brew install samba` — see below |
| CasaOS migration | ✅ | ❌ Hidden — CasaOS does not run on macOS |

**About Samba on macOS.** macOS ships `/usr/sbin/smbd`, but it is Apple's own SMB server,
not Samba: it does not read `smb.conf`, and its shares are defined in System Settings →
General → Sharing. anpan-os manages shares by writing a config file and including it from
`smb.conf`, which only works with real Samba. Rather than accepting shares that would
silently never appear, anpan-os detects which server is present and says so. Install Samba
with `brew install samba` to manage shares from anpan-os, or use System Settings to manage
them natively.

**Port 5000 and AirPlay.** macOS runs AirPlay Receiver by default on Apple Silicon, and it
holds ports **5000 and 7000** through Control Center. Its port cannot be changed. The
installer therefore probes 5000 before writing the config: where it is free — the normal
case on Linux — nothing changes, and where it is not, the next free port is used and the
reason is recorded both in the installer output and as a comment in `config.toml`. If every
preferred port is taken the search widens rather than guessing; if nothing at all is free
the install stops instead of writing a port it knows cannot bind. To use
5000 on a Mac, turn AirPlay Receiver off in System Settings → General → AirDrop & Handoff
and edit the port back.

**Docker socket discovery.** The daemon runs as root, while every macOS Docker runtime puts
its socket in a user's home directory. anpan-os finds it — root can connect to a socket it
does not own — and points the `docker` CLI at the same one via `DOCKER_HOST`, so no Docker
Desktop setting needs changing.

**Full Disk Access.** macOS protects Desktop, Documents, Downloads, iCloud Drive and
external or network volumes, and root is not exempt: a program must be granted Full Disk
Access first. Until then the Files page refuses those folders, with an error that says so,
and the System Doctor shows a "Full Disk Access" warning. To grant it, open System Settings →
Privacy & Security → Full Disk Access, add `/usr/local/bin/anpan-os` (the + button, or drag
it in), turn it on, then restart the service with
`sudo launchctl kickstart -k system/io.anpan.anpan-os`. Those steps are for the installed
service. If you start `sudo anpan-os` by hand from a terminal, macOS attributes that process
to the terminal application, so grant Full Disk Access to your terminal instead, then quit and
reopen it. macOS ties the grant to the binary, so after an update replaces it you may need to
switch it off and on again, or remove and re-add it, and restart.

The grant is broad: it also lets anpan-os (which runs as root, for everyone who can sign in and
use Files) read protected data such as Messages, Mail and Safari history, not only the folder
that failed, and a background service has no narrower choice, as macOS shows its per-folder
prompts only to programs with a window. The same "Operation not permitted" can also come from a
locked item or a system-protected one, which the grant does not open. The error says which it
is when it can tell (a locked or system-protected item shows in its flags, and some folders are
the privacy protection's), and says so plainly when the cause is not clear, so not every denial
gets a verdict.

---

## Install

> ⚠️ **anpan-os must run as root.**
> Without root, Docker socket access, the file manager, and CasaOS migration are either limited or unavailable.

### One-liner (Linux and macOS)

Downloads the release binary for your OS and architecture, verifies the SHA256 checksum, creates a default config, installs a service, and starts it — all in one step:

```bash
curl -fsSL https://raw.githubusercontent.com/deckyfx/anpan-os/main/install.sh | sudo bash
```

The script detects the platform and installs the matching service:

| | Linux | macOS |
| --- | --- | --- |
| Service | systemd unit at `/etc/systemd/system/anpan-os.service` | LaunchDaemon at `/Library/LaunchDaemons/io.anpan.anpan-os.plist` |
| Config | `/var/lib/anpan-os/config.toml` | `/usr/local/var/anpan-os/config.toml` |
| Binary | `/usr/local/bin/anpan-os` | `/usr/local/bin/anpan-os` |
| Logs | `journalctl -u anpan-os -f` | `tail -f /usr/local/var/anpan-os/anpan-os.log` |

If you prefer not to pipe to `sudo bash`, see [Manual download](#manual-download) below.

**The same command updates an existing install**, and re-running it is cheap: the checksum is fetched before the binary, so a host that is already current downloads nothing and the service is never restarted.

Options go after `bash -s --`:

```bash
# See what's available (no root needed)
curl -fsSL .../install.sh | bash -s -- --list

# Install or roll back to a specific release
curl -fsSL .../install.sh | sudo bash -s -- --release v0.7.0

# Never prompt (CI, automation)
curl -fsSL .../install.sh | sudo bash -s -- --yes
```

| Option | Effect |
| --- | --- |
| `-l, --list` | List available releases and exit. Does not require root. |
| `-r, --release TAG` | Install a specific release instead of the latest. Going backwards is treated as a rollback: it warns and asks for explicit confirmation. |
| `-y, --yes` | Never prompt. Implied automatically when no terminal is available. |
| `-f, --force` | Reinstall even when the installed binary is already identical. |

> ⚠️ **On rollback:** the config file and database are not downgraded, so an older binary may not understand state a newer one wrote.

After the script completes:

```bash
# Linux
systemctl status anpan-os
journalctl -u anpan-os -f

# macOS
sudo launchctl print system/io.anpan.anpan-os
tail -f /usr/local/var/anpan-os/anpan-os.log
```

Open `http://<your-server-ip>:5000` and complete the setup wizard on first run.

### Manual download

```bash
# Detect OS and architecture.
# macOS reports "arm64" where Linux reports "aarch64" — both mean the same binary.
case "$(uname -s)" in Linux) OS=linux ;; Darwin) OS=darwin ;; esac
case "$(uname -m)" in x86_64|amd64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; esac

# Download binary + checksum.
# Keep the published asset name: the .sha256 file names that file, so renaming it
# on download makes verification fail to find it.
ASSET="anpan-os-${OS}-${ARCH}"
BASE="https://github.com/deckyfx/anpan-os/releases/latest/download"
curl -fsSL "${BASE}/${ASSET}"        -o "${ASSET}"
curl -fsSL "${BASE}/${ASSET}.sha256" -o "${ASSET}.sha256"

# Verify, and stop if it fails — macOS has no sha256sum
if [ "$OS" = darwin ]; then
  shasum -a 256 -c "${ASSET}.sha256" || exit 1
else
  sha256sum -c "${ASSET}.sha256" || exit 1
fi

# Install
chmod +x "${ASSET}"
sudo mv "${ASSET}" /usr/local/bin/anpan-os

# macOS only: strip the Gatekeeper quarantine flag curl set, or the binary
# is killed on launch with no useful message.
[ "$OS" = darwin ] && sudo xattr -d com.apple.quarantine /usr/local/bin/anpan-os 2>/dev/null

# Run
sudo anpan-os
```

### Systemd service (manual setup)

```bash
sudo tee /etc/systemd/system/anpan-os.service > /dev/null <<'EOF'
[Unit]
Description=anpan-os Home Server OS
After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service

[Service]
Type=simple
WorkingDirectory=/var/lib/anpan-os
ExecStart=/usr/local/bin/anpan-os
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now anpan-os
```

### Upgrading

Each of these installs the latest release over the existing binary, after verifying its SHA-256 checksum, and restarts the service. The config file and database are kept; any database migrations run on the next start.

**From the terminal** (v0.13.1 and later):

```bash
anpan-os --upgrade --check   # is a newer release out? (no root needed)
sudo anpan-os --upgrade      # download, verify, install, restart
```

**From the web UI:** open the version dialog and choose **Update now**. The download runs on the server and the dialog shows its progress, so it works behind a reverse proxy that cuts off slow requests. Closing the dialog or reloading the page does not stop it: open the dialog again to follow it.

**With the install script:** re-run the [one-liner](#one-liner-linux-and-macos). It also does what the other two cannot: install a specific release with `--release`, or roll back to an older one.

Notes:

- `--upgrade` replaces the binary it was started from, wherever that is, so it needs write access there. That is why it needs `sudo` for `/usr/local/bin/anpan-os`. It checks this before downloading anything.
- Only one update runs at a time. If a terminal upgrade and a web update overlap, the second one is refused and nothing is downloaded. The refusal names the process that holds the update and when it started. Wait for that one to finish rather than deleting `.anpan-os-update.lock`.
- If the service does not come back after an upgrade, restart it yourself: the new binary is already in place.

  ```bash
  sudo systemctl restart anpan-os                               # Linux
  sudo launchctl kickstart -k system/io.anpan.anpan-os          # macOS
  ```

- v0.13.0 and earlier have no `--upgrade`. Upgrade those through the web UI or the install script; from then on, `--upgrade` works.

---

## Getting Started (development)

```bash
# Clone
git clone git@github.com:deckyfx/anpan-os.git
cd anpan-os

# Install dependencies
bun install

# Run database migrations
sudo bun run migrate

# Start (development, with hot reload)
sudo bun run dev
```

Open `http://localhost:3000` and complete the setup wizard on first run.

> Running as root ensures all features work in development the same way they do in production.

---

## CLI

Running `anpan-os` with no arguments starts the server. These flags run a single task and exit. Any other argument is an error, so a mistyped command never starts a second server:

| Flag | Purpose |
| --- | --- |
| `--upgrade [--check]` | Install the latest release and restart the service. With `--check`, only report whether one is available. See [Upgrading](#upgrading) |
| `--doctor` | Check required system binaries and report what is missing |
| `--compose-doctor [--all]` | Report which compose file each stack's containers were created from. Exits non-zero when any stack needs repair, so it can gate a deploy script. `--all` lists healthy stacks too |
| `--compose-repair <stack…>`<br>`--compose-repair --all` | Re-anchor stacks onto the managed compose folder. Containers are recreated; named volumes and networks are kept |
| `--reset-user` | Wipe the users table, so the setup wizard runs again on next start. With password sign-in limited to the local network, finish setup from the LAN address |
| `-v, --version` | Print version |
| `-h, --help` | Show help |

**Why compose drift happens:** `docker compose up -d` only recreates containers whose service definition changed. Untouched containers keep the labels of whichever compose file created them, so moving a stack can leave part of it anchored to the old path — and once that file is deleted, those containers reference something that no longer exists. `--compose-doctor` finds them; `--compose-repair` fixes them.

```bash
sudo anpan-os --compose-doctor          # what drifted?
sudo anpan-os --compose-repair mystack  # fix one stack
```

Repair refuses rather than destroys: if the managed compose file does not define a service that is currently running, it names that service and stops, so you can merge the files by hand first.

---

## API access

Scripts and AI agents can call the same API the web UI uses. Going through anpan-os rather than running `docker compose` by hand keeps its records (stack metadata, update results, the managed compose folder) in step with what is actually running.

**Create a key:** **Account → API keys** (click your name in the top bar). Pick a scope and an expiry, confirm with your current password, and copy the token. It is shown once. Then:

```bash
export ANPAN_API_KEY="anpan_…"
curl -H "Authorization: Bearer $ANPAN_API_KEY" https://anpan.local:5000/api/docker/stacks
curl -H "Authorization: Bearer $ANPAN_API_KEY" https://anpan.local:5000/api/openapi.json   # every route, for agents
```

| Scope | Allows |
| --- | --- |
| `read` | GET requests, except files |
| `operate` | `read`, plus creating, starting, stopping and updating stacks and containers (and cancelling those jobs), the update check, App Store, bookmarks and port notes. Not deleting a stack (it removes volumes), prune, files, Samba or shutdown |
| `full` | Everything the web UI can do, except account settings, backups and managing API keys |

A request outside the key's scope gets **403**; a wrong, revoked or expired key gets **401**. The rules (`src/lib/api-key-scope.ts`) are prefix and method grants, checked in order. A new route under an existing prefix inherits that prefix's grant for the methods it lists, so a new `GET /api/docker/…` is readable with a `read` key. A request that matches no grant, such as anything under a new prefix, needs `full`.

Things to know:

- **Treat any `operate` or `full` key like a root password.** A key that can deploy a compose file can mount any host path into a container.
- **Keys cannot manage keys, change the password, touch the avatar, or change server settings** (authentication, the login screen, the app's wallpaper). Those routes accept only a signed-in browser; a key cannot read the wallpaper through the app's own API. (A key with full scope also has the Files API, which reads anything under the Files root with the server's own rights, and the runtime folder is under that root by default, so the picture's file is within that existing grant; set the Files root so it does not contain `RUNTIME_CONFIG_DIR` to keep it out.)
- **Changing your password revokes every API key**, the same way it signs out every browser.
- Each key shows when and from which address it was last used. Every write made with a key is logged as `[api-key] <name> (<id>) <METHOD> <path>` in the service log (`journalctl -u anpan-os`).
- **Installs, deploys, updates, repairs and CasaOS migrations start a job** and answer `202` with it (`409` with the job in the way when that stack is busy). Follow it with `GET /api/jobs/<id>` (status and log so far) or the event stream `GET /api/jobs/stream` (`curl -N`); stop it with `POST /api/jobs/<id>/cancel`. Compress and extract jobs name files in their titles and logs, so only a `full` key sees them: to a `read` or `operate` key they are not listed, not streamed, and answer `404`. Container logs still stream as Server-Sent Events.

### MCP access

AI agents can manage apps through anpan-os over the [Model Context Protocol](https://modelcontextprotocol.io), at `/api/mcp`, with the same API keys. In Claude Code:

```bash
export ANPAN_API_KEY="anpan_…"
claude mcp add --transport http anpan https://anpan.local:5000/api/mcp \
  --header "Authorization: Bearer $ANPAN_API_KEY"
```

Or in a project's `.mcp.json`, keeping the key in an environment variable:

```json
{
  "mcpServers": {
    "anpan": {
      "type": "http",
      "url": "https://anpan.local:5000/api/mcp",
      "headers": { "Authorization": "Bearer ${ANPAN_API_KEY}" }
    }
  }
}
```

| Tools | Scope needed |
|---|---|
| `list_stacks`, `get_stack`, `stack_logs`, `list_missing_stacks`, `system_status`, `list_ports`, `search_app_store`, `get_app_store_compose`, `get_job`, `wait_for_job` | `read` |
| `install_stack`, `install_app_store_app`, `update_stack_file`, `update_stack_images`, `start_stack`, `stop_stack`, `restart_stack`, `cancel_job`, `forget_missing_stack` | `operate` |
| `delete_stack` | `full` |

- **Each tool calls the API route it stands for, with the agent's key.** A key gets only the tools its scope allows, and everything a tool does is held to the same checks, jobs and audit log as the route. Files, Samba, shutdown, prune, backups and accounts have no tools.
- **Jobs are waited for.** Install, update and start tools wait for their job (25 s by default, up to 45 s, inside the 60 s Claude Code allows for an answer to start) and return its state and log; a job still running is followed with `wait_for_job`.
- **Claude Desktop and claude.ai custom connectors** connect from Anthropic's cloud, not from your computer, so they cannot reach anpan-os on a LAN address. For Claude Desktop on the same network, a local bridge such as the third-party `mcp-remote` connects to `/api/mcp` with the same header. A connector to an anpan-os reachable from the internet is untested.
- The endpoint is stateless and answers POST only (Streamable HTTP with JSON responses); a browser session is refused, only an API key works.

---

## Authentication settings

**Server settings → Authentication** (in the menu under your name, next to Account) decides how people sign in. Changes take effect as soon as they are saved, no restart. Saving asks for your password again unless you signed in moments ago. An install that never saved them behaves as before: password everywhere, passkeys on, no OpenID Connect.

- **Password sign-in: everywhere, or only on the local network.** "Only on the local network" accepts the password (and first-time setup) only when all of these hold: anpan-os is opened by an IP address, `localhost` or a `.local` name; the connection itself comes from a private or loopback address; and the request did not come through a reverse proxy (it carries no `X-Forwarded-For`, `X-Real-IP`, `Forwarded` or `X-Forwarded-Host`). So `https://192.168.1.10:5000` on your network works, and `https://anpan.example.com` through Nginx Proxy Manager does not, even from inside the house. The check trusts a direct connection from a private address that carries none of those headers, so do not put a header-less TCP relay or port forward in front of anpan-os that makes outside connections arrive from a private address (a forwarder on another LAN machine, say): through it, anyone on the internet would count as local. A router's ordinary port forward keeps the real source address and is fine. There is no "off": if the OIDC provider or the proxy is down, the password on the local network is how you get back in.
- **Passkeys** on or off.
- **Require two-factor sign-in with the password.** Can be turned on once your account has two-factor sign-in on, and while it is on, two-factor sign-in cannot be turned off in Account → Security. Passkeys and OpenID Connect do not ask for the code.
- **No lockout.** Saving refuses a combination that would leave you no way to sign in from where you are now, such as password local-only with no passkey for this address and no linked, tested OpenID Connect sign-in. Unlinking the last identity, or removing the last passkey for this address, is refused the same way. On the local network the password always works, so nothing can lock you out there.
- **config.toml wins.** A method turned off with `disable_login_method` under `[auth]` stays off whatever is saved here; the page shows it locked ("turned off in config.toml"), and saving cannot turn it back on. Use it to switch a method off for good, outside the reach of anyone signed in.

### OpenID Connect (OIDC)

Any provider that follows OpenID Connect works; the steps use Pocket ID as the example.

1. In your provider, create an OIDC client for anpan-os. Add the **callback URL** shown on the settings page (`https://<address>/api/auth/oidc/callback`), once for each address you open anpan-os at: the domain and the LAN IP. Scopes: `openid profile email`. A public client (no secret, PKCE only), which Pocket ID offers, works as well as one with a secret.
2. In **Server settings → Authentication**, enter the provider's **issuer URL** (exactly as it names itself; for Pocket ID, its address with no slash at the end), the **client ID** and the **client secret**, and save. The secret is never shown again; leave the field blank to keep it.
3. Press **Test**. You sign in at the provider and come back; nothing changes about who is signed in here. Sign-in with it can be turned on only after a test succeeds, and changing the issuer, client ID or client secret needs a new one.
4. Turn on **Show "Sign in with OpenID Connect" on the sign-in page** (the label is yours to change) and save.
5. In **Account → Security**, press **Link** (it is named after the button label, e.g. **Link OpenID Connect**). Only identities linked there can sign in: anpan-os matches the identity's issuer and subject, never an email address or username, so an account at the provider that you did not link gets a refusal. Linking also counts as a successful test.

A provider that runs on this same machine behind the reverse proxy, as Pocket ID often does, is only as available as they are; keep the password on the local network, or a passkey, as the way back in.


---

## Login screen

**Server settings → Login screen** changes what everyone sees before they sign in, and it takes effect as soon as it is saved:

- **Title**, shown instead of "anpan-os" as the heading and in the browser tab (so two tabs for two machines are told apart). Blank brings "anpan-os" back, at most 60 characters. anpan-os never puts the machine's name there by itself: the sign-in page can be reached from the internet through a tunnel, and must not announce the host name. **Use this machine's name** fills the field from the host name (without a trailing `.local`), and you then save it.
- **Logo**, in place of the anpan icon: PNG, JPEG or WebP, up to 1 MB (the browser shrinks a bigger one to 512 px first).
- **Background image**, behind the sign-in card under a dark layer, so the card and heading stay readable in the light and dark theme: PNG, JPEG or WebP, up to 5 MB (the browser shrinks it to at most 1920 px on its longer side first). SVG is not accepted.

Remove an image and the anpan icon or the plain background comes back. The title, logo and background are **public**: anyone who can reach the server sees them with no sign-in, so put nothing private in them. The images are kept in `branding/` under the runtime directory. They are not part of a system backup (the title is): after a restore, upload them again.

---

## Wallpaper

**Server settings → Appearance → Main app** puts a picture of your own behind the pages of the app you see once signed in. One wallpaper, with a switch for each of **Home**, **Files** and the **App Store** (all on once a picture is set); Settings, Account, the Terminal and Backups always stay plain.

- **Wallpaper**: PNG, JPEG or WebP, up to 5 MB (the browser shrinks it to at most 1920 px on its longer side first). SVG is not accepted.
- **Veil**, 0 to 80 %: a layer over the picture in the page's own colour (dark in the dark theme, pale in the light one), so text that sits straight on the picture stays readable.
- **Panel opacity**, 0 to 100 %, and **blur**: the cards, tiles and bars on the page let the picture show through by this much, with the picture behind them blurred if you like. 100 % is the solid panel the app has without a wallpaper. Menus, dialogs, drawers, notifications and the Music Player always stay solid. The page warns when the opacity is low enough that small text could be hard to read over a very bright or very dark picture, in either theme; it judges the faintest grey the pages use for real text (the App Store's taglines among them), not only the main text, so with the veil turned down it asks for more opacity than the default 80 %.

The preview beside the settings shows a sketch of the Home page in the light or dark theme with whatever is on the page, saved or not (so it follows Home's switch).

**Private.** Unlike the login screen's background, the wallpaper is served only to a signed-in browser: never without a session, never to an API key whatever its scope, and never to another site's page (a request the browser marks `Sec-Fetch-Site: cross-site` is refused). It is not offered to MCP or the OpenAPI document.

**Caching.** The picture is sent `private, no-cache` with an ETag, so the browser asks the server every time it uses it, and the server answers 401 without a session and 304 ("unchanged") only with one. A browser that signed out may still hold the bytes on disk, but cannot show them without asking, and the answer is no.

**Where it is kept.** In `appearance/` under the runtime directory, as `wallpaper-<version>`: each new picture is a new file, the settings are saved to point at it, and only then is the old file deleted, so a failed save leaves the old picture exactly as it was. A file the settings do not name is ignored, and removed at the next change or start-up. It is not part of a system backup (the settings are). After a **restore** the settings may name a picture whose file is not there: that is treated as no wallpaper (nothing is advertised, nothing 404s in the page), and the next upload sets it again.

**Uploads** are judged from their headers before the body is read: the size limit (the file's, plus a little for the multipart framing), the session and the origin are checked first, and an upload that does not state its size (a chunked body, no `Content-Length`) is refused with 411. Browsers and `curl -F` send a length; a reverse proxy that streams the body chunked to anpan-os must buffer it instead (nginx does by default). The login screen's logo and background uploads work the same way.

---

## Terminal

**Menu → Terminal** opens a terminal on the machine, in a new tab. It starts at the system's login prompt: sign in with a Linux or macOS username and password, not the anpan-os ones, and use `sudo` from there. anpan-os runs as root, but the terminal is never root's by itself. An account without a password, such as one that only uses SSH keys, cannot log in.

- **Coming back** — a reload or a lost connection returns to the same terminal, for up to 10 minutes and while that browser is still signed in. Signing out of anpan-os ends that browser's terminals, and signing in again does not bring them back. Changing the password ends all of yours, and restarting anpan-os ends every one. Use `tmux` for work that must outlive that.
- **Commands are recorded** — the **Commands** button lists what was run, where, by which system user and how it ended, so you can look back. The shell reports them (zsh, and bash 4.4 or newer), not the keyboard, so passwords typed at a prompt are not in it. A password written in a command is: start the command with a space to leave it out. What runs inside `sudo -i`, `ssh`, a script or another shell is not listed, and bash leaves out a repeat of the previous command where its history does. A bash startup file that sets `PROMPT_COMMAND` without keeping what was in it turns recording off for that user. The latest 10,000 are kept, in anpan-os's database, so they are part of a system backup.
- **Who can use it** — only a signed-in browser. API keys and MCP clients cannot open a terminal or read the record.
- **Reverse proxy** — it must allow WebSockets. Use HTTPS: without it, others on the network could read the password you type.
- **Turning it off** — `enabled = false` under `[terminal]` removes the terminal, and `record_commands = false` stops the recording. Restart anpan-os after the change.

---

## Configuration

On first run, a config file is created at `/var/lib/anpan-os/config.toml`:

```toml
[server]
port = 3000
bind = "local"   # "local" = 127.0.0.1 | "public" = 0.0.0.0
# tls_cert = "/path/to/cert.pem"
# tls_key  = "/path/to/key.pem"
# http2 = false   # also serve HTTP/2; needs tls_cert / tls_key (see below)

[compose]
# folder = "/custom/path/composes"   # defaults to /var/lib/anpan-os/composes

[apps]
# data_root = "/DATA/AppData"   # one data folder per app; defaults to /var/lib/anpan-os/appdata
# puid = 1000                   # $PUID / $PGID / $TZ for apps that ask for them (CasaOS-style)
# pgid = 1000
# tz = "Europe/Berlin"          # defaults to this machine's time zone

[files]
root = "/"   # root path the file manager can browse
# extract_max_gb = 10   # largest total size an archive may expand to when extracted

[terminal]
# enabled = true           # false removes the terminal in the browser
# record_commands = true   # false stops keeping a record of the commands run in it

[auth]
# disable_login_method = []   # "form" (password) and/or "passkey": off for good, whatever
#                             # Server settings → Authentication says. Needs a restart.
```

All runtime data (config, database, compose files) lives under `/var/lib/anpan-os/` by default — easy to back up or relocate.

**HTTP/2.** `http2 = true` under `[server]` serves HTTP/2 alongside HTTP/1.1 on the same port, when TLS is on; without TLS it is ignored, with a warning at start. Over HTTP/1.1 a browser opens at most six connections to a site, and the dashboard keeps several live streams open (jobs, update checks, installs), so with a few tabs open other requests can sit waiting; HTTP/2 carries everything on one connection. It is off by default while Bun calls it experimental. Bun serves no WebSockets over HTTP/2, so the terminal relies on the browser opening an HTTP/1.1 connection for it, which Chrome does. Behind a reverse proxy this setting does not matter: turn on HTTP/2 in the proxy instead (in Nginx Proxy Manager, "HTTP/2 Support" in the proxy host's SSL tab), which keeps talking HTTP/1.1 to anpan-os.

---

## Scripts

| Command | Description |
|---|---|
| `bun run dev` | Start with hot reload |
| `bun run migrate` | Apply pending database migrations |
| `bun run db:generate` | Generate a new migration from schema changes |
| `bun run typecheck` | TypeScript type check (zero errors enforced) |
| `bun run test` | Run test suite |

---

## Project Structure

```
src/
├── app.ts                  # ElysiaJS app factory
├── config.ts               # TOML config loader
├── db/                     # Drizzle ORM schema + migrations
├── lib/                    # Docker client, CasaOS parser, commands
├── plugins/                # Route plugins (auth, docker, compose, files, app-store…)
├── stores/                 # DB repository classes
└── public/
    └── app/
        ├── components/     # Shared UI components
        ├── lib/            # Eden Treaty API client
        ├── pages/          # React page components
        └── stores/         # Zustand client stores
```

---

## Changelog

See [ROADMAP.md](ROADMAP.md) for a full list of changes per release.

---

## License

MIT — see [LICENSE](LICENSE).
