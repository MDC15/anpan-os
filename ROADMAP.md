# Roadmap

## v0.18.0 — 2026-12-23

A music player, themes, a login screen and wallpaper of your own, a reworked Files page, and file work done as the folder's owner instead of root.

### New features
- **Music Player.** It keeps playing while you use the rest of anpan-os: a mini-player bar on every page and a full page at `/music` with the queue and playlists. Open music files or `.m3u`/`.m3u8` playlists from Files, or use Play Next, Add to Queue, Add to Playlist… and Play folder. Media keys and lock-screen controls work, with shuffle and repeat. Playlists are saved per user on the server, and the queue survives a reload
- **ID3 tag editor.** "Edit ID3 tags…" in Files edits an MP3's title, artist, album, track and disc numbers, genre, composer, lyrics and more, and replaces or removes its cover art. Nothing is written until Save, and only the fields you changed
- **System, Light and Dark themes.** A switch in the top bar. System follows your computer's setting as it changes, and the choice is kept per browser. Secondary text is much easier to read in both themes
- **A login screen of your own.** Server settings → Appearance → Login screen sets the title (also used in the browser tab), a logo and a background picture, with the sign-in card's opacity and blur, and shows a live preview of unsaved changes. Handy for telling two servers apart
- **A wallpaper behind the app.** Appearance → Main app puts one picture behind Home, Files and the App Store, with a switch per page, a veil and see-through panels. The page warns when your choices may make small text hard to read
- **Edit every env file of a stack.** The stack editor's env tab is now Env Files: `.env` and every other `*.env` the stack reads through `env_file:`, plus + New file. Saving deploys them together with the compose file. The API and the MCP tools can read and write them too
- **Zip and extract in Files.** Compress to zip, Extract here and Extract to… for `.zip`, `.tar`, `.tar.gz` and `.tgz`, as background jobs with a progress dialog. Nothing is ever overwritten: a name that is taken becomes `name (2)`, and every archive is checked before anything is written
- **The Files side panel moves to the left,** with Bookmarks above Drives (open, rename, remove, or bookmark the current folder) and Samba in a Sharing card that shows whether it is running. The Samba manager has Shares and Configs tabs. Home goes to your configured start path
- **A breadcrumb address bar in Files.** Click a folder in the path to open it. Click the empty part of the bar, the pencil, or press Ctrl+L to type a path. Long paths fold into a « menu. The side panel and the file list scroll on their own, and the column header stays in view
- **File work as the folder's owner.** Extracting or compressing into a folder another user owns, and saving env files in a stack folder a user owns, now run as that user instead of root. A symlink or rename trick in that folder can only reach what its owner already could. Everything else in Files still runs as root. On Linux this needs `setpriv`, which `anpan-os --doctor` checks
- **HTTP/2, if you want it.** `[server] http2 = true` serves HTTP/2 alongside HTTP/1.1 when TLS is set up. Off by default
- **macOS Full Disk Access.** When macOS privacy blocks a folder, Files says so and how to grant Full Disk Access, and System Doctor shows whether anpan-os has it

### Bug fixes
- **Smaller, faster binaries.** Release binaries are built with Bun 1.5 ahead of time, each on its own platform, and every one is started once before it is published. On Linux the server starts about six times faster and uses about a quarter less memory at rest
- **Env file saves are all or nothing.** A save writes a new file and renames it into place, so a crash leaves the old file or the new one, never half of each. Owner and mode are kept. ACLs and extended attributes on env files are not, and a container that mounts an env file directly (not through `env_file:`) needs to be recreated to see a change
- **Env files that cannot be saved safely say why.** Saving a read-only env file, one over 1 MiB or one owned by another user, and opening one that is not UTF-8 text, are refused with the reason instead of quietly changing the file
- **A redeploy leaves unchanged env files alone,** and no longer lets Docker create missing data folders as root when it cannot tell who should own them: it stops and says what to set
- **Rejected Files settings are undone and reported** instead of staying on screen as if saved
- **Escape closes only the top dialog,** not every dialog stacked under it
- **Samba reports refusals.** A refused change with no message is no longer shown as a success, and a failed status check no longer shows as "not patched"

---

## v0.17.1 — 2026-12-15

anpan-os has its own icon.

### Bug fixes
- **A favicon.** The browser tab shows the anpan-os icon instead of a blank page icon
- **The icon is the logo** in the top bar and on the sign-in and setup screen, in place of the bread emoji
- **The icon at a fixed address.** anpan-os serves it at `/anpan-icon.svg`, for an identity provider's client logo, a bookmark or another dashboard. Behind Nginx Proxy Manager, a custom `location = /anpan-icon.svg` block that served the icon is no longer needed, and can be removed once this version runs

---

## v0.17.0 — 2026-12-15

Server settings, sign-in with OpenID Connect, and app links that follow the address you open anpan-os at.

### New features
- **Server settings → Authentication.** A new page, in the menu under your name next to Account, decides how people sign in. Changes take effect when saved, with no restart. Saving asks for your password again unless you signed in moments ago
- **Password sign-in everywhere, or only on the local network.** "Only on the local network" accepts the password when anpan-os is opened by IP address, `localhost` or a `.local` name, directly on your network. A request that came through a reverse proxy never counts as local. There is deliberately no "off": if the identity provider or the proxy is down, the password at home is the way back in
- **Passkeys can be turned off** from the same page
- **Require two-factor sign-in with the password.** It can be turned on once your account has two-factor sign-in, and two-factor sign-in cannot be turned off while it is required
- **Sign in with OpenID Connect.** Works with any OpenID Connect (OIDC) provider, such as Pocket ID, Authelia, Authentik or Keycloak. Enter the issuer, client ID and secret, press **Test**, then link your identity once in Account → Security. Only a linked identity can sign in. An account at the provider that merely has your email address cannot. The button text is yours to choose
- **No lockout.** A setting, an unlink or a passkey removal that would leave you no way to sign in from where you are is refused
- **A login method turned off in `config.toml` stays off.** The page shows it as locked
- **Links by host.** An app can open at a different address depending on how anpan-os was opened, for example `https://jellyfin.example.com` from `anpan.example.com`, and `http://192.168.1.10:8096` at home. Set them under Edit → App Config; a new row starts with the address you are on

### Bug fixes
- **An app with no address no longer links back to anpan-os.** Opened at a domain behind a reverse proxy, such a tile opened anpan-os itself. It now says there is no link from this address, and where to add one
- **Updating an app clears its update badge.** The yellow dot and the "N images can be updated" count stayed until the next full check. They now clear as soon as the update succeeds, on every open page, even if the tab was closed while it ran. An app whose update failed keeps its badge
- **The image report and update dialogs use the screen.** On a desktop they are wider and taller, the job log fills the dialog, and image names are shown in full
- **Saving an app's settings reports a refusal.** Save showed "Settings saved" even when the server turned the change down
- **The App Config address row fits a phone**

---

## v0.16.3 — 2026-12-11

Update now gets its answer at once and shows the download as it happens.

### Bug fixes
- **Update now no longer fails behind a reverse proxy.** The button used to wait for the whole download, about 117 MB, so a proxy with a 60-second limit cut it and the page said "Update failed" while the update carried on. The server now answers as soon as the update has started, and the download continues in the background
- **The download shows its progress.** The version dialog shows a bar with how much has arrived, then "installing", then reloads the page once the new version is running
- **The page follows an update it did not start.** Opening the version dialog during an update, or reloading the page in the middle of one, picks up the progress where it is
- **The page notices the restart.** When the new version comes back, the page reloads instead of staying on the last percentage. If anpan-os restarts without the new version, or does not come back, the page says so
- **"An update is already in progress" says who holds it.** The refusal names the process and how long ago it started, so you can wait for it instead of deleting the lock

---

## v0.16.2 — 2026-12-11

The API keys page shows the keys, with creating one and the how-to in their own dialogs.

### Bug fixes
- **API keys keeps to its list.** Create key opens the form in a dialog, and How to use? opens the curl, OpenAPI and MCP examples in another. A new key's token still shows on the page, once, until you say you have saved it
- **Form dialogs stay open on a click outside them.** Creating a key, choosing a folder, ports, deleting a stack, migrating from CasaOS and the Files settings close only with Cancel, ✕ or Escape, so a stray click no longer throws away what you typed
- **Tab stays inside the two API key dialogs**, and each example in How to use? can be reached with Tab and scrolled with the arrow keys
- **The API keys page fits a phone.** Once a key existed, the page was wider than the screen, and the buttons at the top ran off its edge

---

## v0.16.1 — 2026-12-06

The Security page reads top to bottom on a wide screen.

### Bug fixes
- **The Security cards stack in one column.** On a wide screen, Password, Two-factor sign-in and Passkeys sat side by side at different heights. They now follow one another down the page at every width, in a column that does not stretch across a very wide screen

---

## v0.16.0 — 2026-12-06

Two-factor sign-in, several passkeys per user, and a dashboard that works on a phone.

### New features
- **Two-factor sign-in with an authenticator app.** Turn it on under Account → Security by scanning a QR code with Google Authenticator, 1Password, Aegis or any other TOTP app. From then on, signing in with a password also asks for the 6-digit code. Signing in with a passkey does not, since the passkey already proves the device
- **Ten one-time recovery codes** come with it, for when the phone is not at hand. Each works once, and a new set can be made at any time. The card shows how many are left
- **Several passkeys per user.** Add one for each device you use, and a spare security key. Each can be renamed and removed, and the list shows the address each one works at and when it was last used
- **Security changes ask for the password again** unless you signed in within the last 10 minutes: turning two-factor sign-in on or off, new recovery codes, and adding a passkey
- **Wrong codes slow down per account**, whichever sign-in they come from, up to 15 minutes between tries
- **With password sign-in turned off, you cannot remove your way out.** The last passkey, and the last one that works at the address you are using, cannot be removed
- **Side panels fold away.** On the dashboard and in Files they collapse on a wide screen, and on phones and tablets they open as drawers you can swipe shut
- **The three-dot menus show on touch screens**, where there is no mouse to hover over a tile
- **Pull update stands out** in a tile's menu once an update has been found for that app

---

## v0.15.1 — 2026-12-04

Update now really restarts anpan-os.

### Bug fixes
- **Update now runs the version it installed.** It put the new version in place but never restarted anpan-os, so the old one kept running and the page still showed it
- **Restart now on the Backups page restarts too.** It had the same fault, so a staged system restore was not applied until anpan-os was restarted some other way
- **The page waits for the new process before it reloads.** It reloaded for the first answer, which could come from the old one. If the restart is refused, it shows why, and if nothing happens for two minutes, it says so

---

## v0.15.0 — 2026-12-03

A terminal in the browser, behind the system's own login, with a record of the commands run in it.

### New features
- **Menu → Terminal opens a shell on the machine.** It starts at the system's login prompt, so you sign in with a Linux or macOS username and password and use `sudo` from there. anpan-os runs as root, but the terminal is never root's by itself
- **It survives a reload or a lost connection.** The same terminal is there again for up to 10 minutes, while that browser is still signed in. Signing out of anpan-os ends its terminals, and changing the password ends all of yours
- **Commands lists what was run**, where, by which system user and how it ended, with search and a way to clear it. zsh and bash report the commands themselves, so passwords typed at a prompt are not recorded. Start a command with a space to leave it out
- **Prompt icons show on any computer.** FiraCode Nerd Font Mono is built in
- **Only a signed-in browser can use it.** API keys and MCP clients can neither open a terminal nor read the commands
- **Both can be turned off** in `config.toml`, under `[terminal]`: `enabled = false` removes the terminal, and `record_commands = false` stops the recording. The README's new **Terminal** section has the details

---

## v0.14.4 — 2026-12-03

Restart and Shut down are in the menu on macOS.

### Bug fixes
- **The menu on a Mac now has Restart and Shut down.** anpan-os could already do both there, but the menu showed them only where `systemctl` is installed, which is never the case on a Mac. The menu now goes by what the server says it can do. As before, anpan-os has to run as root
- **The restart confirmation tells Mac users what to expect.** It promised that every app comes back. On a Mac, apps come back only if Docker (Docker Desktop, Colima, …) is set to start by itself, and with FileVault on, the Mac may wait for a password before anpan-os can start
- **A slow shutdown no longer points Mac users to `systemctl list-jobs`.** That hint is now shown on Linux only

---

## v0.14.3 — 2026-12-02

Restart and Shut down now show what the machine is doing, from the click until it is back or off.

### New features
- **A dialog follows a restart to its end.** It waits until the server can no longer be reached, then until it is back online, and reloads the page by itself
- **A dialog follows a shutdown too.** Once the server can no longer be reached, it says the tab can be closed
- **It says when something is wrong.** A refused command shows the reason. A machine that accepts the command but is still running a minute later is reported, with `systemctl list-jobs` as the place to look, and a restart that takes over five minutes says so. In each case the dialog can be closed; otherwise it stays over the page, also when you press Back

---

## v0.14.2 — 2026-11-30

AI agents can manage apps through anpan-os over the Model Context Protocol, with the API keys from v0.14.0.

### New features
- **An MCP server at `/api/mcp`.** Claude Code and other MCP clients connect with `Authorization: Bearer anpan_…` and get tools to list, inspect, install, update, start, stop, restart and delete stacks, read their logs, check ports and the system, and search and install from the App Store. Agents then go through anpan-os instead of running `docker compose` themselves, so its records stay true
- **Tools follow the key's scope.** A `read` key gets the reading tools only, `operate` adds the tools that change stacks, and only a `full` key can delete one. Each tool calls the route it stands for with the agent's own key, so it is held to the same checks, job locks and audit log; files, Samba, shutdown, prune, backups and accounts have no tools
- **Jobs are waited for.** Install, update and start tools wait for their job (25 s by default, at most 45 s, inside the 60 s Claude Code allows for an answer to begin) and return its state and log; a job still running is reported as running and followed with `wait_for_job`
- **Start a stopped stack.** A new `POST /api/compose/stacks/:name/up` runs as a job. It is refused while the stack is being stopped or restarted, and while another app's restore is replacing a folder the stack mounts
- **Connecting an agent** is explained on Account → API keys (a `claude mcp add` command and a `.mcp.json` entry) and in the README's new **MCP access** section

---

## v0.14.1 — 2026-11-30

Restart and Shut down say what happened, and the Backups page uses the whole window.

### Bug fixes
- **Restart and Shut down failed without a word.** The server ran the command and answered "ok" without waiting for it, and the page dropped any error it did send, so a machine that would not restart looked like a button that did nothing. The server now waits for the command's answer: `systemctl` returns once the shutdown is under way and refuses with a reason (an inhibitor lock, a polkit rule) when it will not. A refusal shows that reason; a restart shows "Restarting the machine…". Each request, and any refusal, is written to the service log
- **Restart and Shut down ask in the standard dialog**, like stopping a stack, instead of the menu item turning into "Confirm restart?". Focus goes back to the Menu button when it closes

### New features
- **The Backups page uses the full width**: two columns on a wide window (Back up now beside the backups), three on a very wide one with a running job's log in the third. A backup's Restore, Download and Delete wrap together in a narrow column

---

## v0.14.0 — 2026-11-29

The app platform release. Installs, deploys and updates run on the server and finish when the
tab is closed; CasaOS apps get the values they expect; scripts and agents can manage stacks
with API keys; and the system and every app can be backed up and restored.

### New features
- **Backups.** A new **Backups** page (top-bar menu) takes a backup of the system — settings, your account, API keys and every app's tile settings — and of the apps you choose: each app's stack folder and its data under the data root. Backups go to `[backups] folder` (by default `<runtime dir>/backups`; a mounted drive or share works), can be downloaded as one `.tar`, and uploaded again, from this machine or another. Media libraries and other folders an app mounts from outside the data root, and named Docker volumes, are not included, and the backup's log names them
- **Consistent copies.** An app is stopped while its data is copied and started again after, even when the copy fails. **Copy while running**, per app, keeps it up instead, at the risk that a database written during the copy does not restore
- **Restore.** Apps are restored one at a time: each is stopped, its folders are replaced by the backup's, its tile settings put back and the services that were running started again. What was there is kept until the restore succeeds and put back if it fails. The system part is checked (it must be a database this version can start on), staged, and applied when anpan-os restarts — **Restart now** on the Backups page
- **Installs that finish without you.** Install, redeploy, update, update-all, CasaOS migrate and repair are server jobs. Close the tab and they carry on; the new **Jobs** menu in the top bar shows them and their logs again. One job at a time per stack
- **Checked before it starts.** One request carries the compose file, `.env` and tile settings, all written before the first start. Compose checks the file, ports another app or container already uses stop the install before anything runs, and data folders are created owned by `PUID:PGID`. A failed install removes what it made, so pressing Install again works
- **CasaOS apps get their values.** `$AppID`, `$PUID`, `$PGID` and `$TZ` are written to the stack's `.env` — only the ones the file uses — and App Store installs put `/DATA/AppData` volumes under the new `[apps] data_root`
- **API keys.** Scoped Bearer tokens (`read`, `operate`, `full`) so scripts and AI agents can manage stacks through anpan-os, with an OpenAPI description at `/api/openapi.json`. Only a hash is stored, the token is shown once, a password change revokes every key, and writes made with a key are logged. No key reaches account settings, key management or backups
- **Account page.** Avatar, password, passkey, Docker Hub sign-in and API keys, as a sidebar of pages opened from your name in the top bar
- **The guided editor edits the YAML in place.** Form changes are written into the file as it is, keeping comments, `ulimits`, `sysctls`, `x-casaos`, `depends_on` conditions and anchors the form does not show; `${VAR:-default}` placeholders survive parsing into the form

### Bug fixes
- **The tag picker failed for every image outside Docker Hub.** Each image now asks its own registry, so `ghcr.io/…` images list their tags
- **Stacks removed outside anpan-os could not be cleared.** System Doctor lists them under **Missing stacks**, with **Forget**
- **A stack installed while the dashboard polled could stay unmanaged**, and an install could overwrite an existing stack
- **Every Compose command names its project and file** (`-p <stack> -f <dir>/docker-compose.yml`), so a `COMPOSE_PROJECT_NAME` in `.env`, a top-level `name:` or a stray `compose.yaml` cannot send a command to a different project or file
- **Uploads could not start on plain HTTP** (a LAN address) in browsers that offer `crypto.randomUUID` only on secure pages

---

## v0.13.2 — 2026-10-24

A fix for the home page's tile menus, which the sidebar cut off.

### Bug fixes
- **A tile's ⋮ menu was cut off in the leftmost column.** The menu was placed inside its tile, right-aligned to it, and the stack menu is 240 px wide while a tile can be 160 px. In the first column it therefore reached about 80 px past the tile, and the scrolling grid around it clipped that part where the sidebar begins, taking the icons and the start of each label. The stack menu, tall enough to run past the bottom of the window, could be cut off there too. Both tile menus now open over the whole page: lined up with their button, kept inside the window, and opened upwards when there is no room below. They follow their button as the page scrolls
- **The tile menus work from the keyboard.** Opening one moves focus to its first action; Escape closes it and returns focus to the ⋮ button; tabbing out of it closes it rather than leaving it open over the page

---

## v0.13.1 — 2026-10-23

A command-line release. `anpan-os --upgrade` updates an installed binary from the terminal,
a mistyped command no longer starts a server, and the binary stops taking configuration
from whatever folder it happens to be started in.

### Security
- **The binary ran code from the folder it was started in.** Bun reads `.env` and `bunfig.toml` from the working directory by default, even in a compiled executable, and `bunfig.toml` can name scripts to preload. v0.13.0 runs such a script before doing anything else — even for `--version` — so a `bunfig.toml` planted in a folder where someone later ran `sudo anpan-os --doctor` would run as root. Compiled binaries now read neither file; `bun run` from source still reads both

### Bug fixes
- **Any unrecognised argument started a full server.** The command-line parser fell back to "serve", so `anpan-os upgrade` — a command that did not exist — launched a second anpan-os in the current folder, with that folder's `.env` deciding where its database went. Only a bare `anpan-os` serves now, which is how the systemd and launchd services run it; anything else is a known command or an error, and a bare word that names one gets a hint (`upgrade` → *Did you mean --upgrade?*)
- **`--help` named `/root/.anpanos` as the config folder**, which no install uses. It now shows the folder the binary actually resolves
- **The migration lock took a live process for a dead one** when that process belonged to another user. Signalling it fails with "permission denied" rather than "no such process", and every failure counted as death, so a second process could take over a running migration's lock
- **A network failure during a web update was reported as a server crash.** GitHub being unreachable, a download dropping part-way, or a proxy's error page where JSON was expected now each answer 502 with what went wrong

### New features
- **`anpan-os --upgrade`** installs the latest release over the running binary and restarts the service; **`--upgrade --check`** only reports whether one is available. It is the web updater's own code, moved out of the HTTP route so both use it: pick this machine's binary, verify its SHA-256, write it beside the current one and rename it into place, then restart through the service manager. It asks for root before downloading 100 MB rather than after, refuses to run from source, and shows progress
- **One update at a time, across processes.** The web updater guarded against a second update with a flag inside the server, which a terminal upgrade — a separate process — could not see. Both now hold one lock beside the binary

---

## v0.13.0 — 2026-10-16

A security and correctness release. Sign-in, sessions and cross-site requests are hardened;
large uploads finally finish; deleting a folder works; and the file manager's root holds as a
boundary through symlinks. **Everyone signs in once more after upgrading.**

### Security
- **Logout ends this browser's session — and only this one.** Logging out used to delete the cookie and nothing else, so a copy of the session token kept working for up to a week. Each sign-in now gets a row in a new `sessions` table, its id travels in the token, and logout deletes it: the token stops working wherever it was copied, while other devices stay signed in. A password change still ends every session. `/api/auth/status` also checked the token's signature alone, so after a password change it reported "signed in" while every route refused the token
- **Requests that change something must come from this server's own pages.** The session cookie's SameSite policy was the only defence against cross-site request forgery, and it is configurable down to `lax`. Every POST, PUT, PATCH and DELETE under `/api` now needs an Origin that is this server — scheme, host and port — or one listed in the new `server.allowed_origins` or in `auth.passkey_allowed_origins`. Requests with no Origin, from scripts and the CLI, are unaffected; `Origin: null`, which an attacker can produce on demand, is refused
- **Password guessing is limited.** Sign-in draws on three budgets — per address and username, per address, and per account — so changing username or spreading guesses across many addresses does not escape the limit. Each budget allows some free failures, then doubles a delay from 1 s to a 30 s cap; never a lockout, and a success clears it. Each address and each account has one password check in flight at a time, so a burst of concurrent guesses is verified one at a time rather than all before the first failure counts. The password-change form has its own limit, per session, so a stolen session cannot block the owner from changing the password
- **The files root is a boundary through symlinks.** With `files.root` narrowed below `/`, a symlink inside it pointing outside passed the containment check, and listing, reading or writing through it reached the rest of the host. Going into a path now follows every link; acting on an entry itself — delete, rename, copy, move — follows only its parents, so a link pointing out of the root can still be removed
- **The config folder cannot be deleted through another name for it.** The guard that keeps a folder delete from taking anpan-os's own database compared spellings, so a symlinked `RUNTIME_CONFIG_DIR`, or macOS's `/var` versus `/private/var`, walked past it
- **The CasaOS migration reads only from known places.** Its compose path — whether the default or one you supply — must lie inside CasaOS's app folder or the file manager's root. Stack names follow the same rule as everywhere else, which allows no dots

### Bug fixes
- **Large uploads never finished.** A 4 GB ISO left the upload dialog open forever: Bun's 128 MB body limit cut the single request off after a few hundred KB, and the dialog had no timeout, error or cancel. Files now go up in 32 MB chunks — resumable, retried per chunk, and renamed into place only after the last byte. The dialog says why a file failed and has a Cancel button
- **A retried upload chunk could leave a "completed" file empty.** The client retries a stalled chunk after 60 s; if the stalled request was still running, it could truncate the file after the retry had already committed it. Each upload's temp file is now handled by one request at a time
- **Deleting a folder had never worked.** `rm` without `recursive` fails on every directory, and the client discarded the error. Folders now delete with their contents, and the files root, system and shared roots, and anything holding anpan-os's own config are refused
- **Unknown routes** returned 500, or for `GET /api/*` the web UI's HTML with a 200. Both are JSON 404s now
- **A compose stack name could escape its folder.** `..%2Fcomposes-x` passed a prefix check with no separator. Stack names are validated once, for every route
- **A deliberately refused request was reported as a server crash.** The error handler turned every status thrown on purpose into a 500
- The upload dialog's auto-close no longer wipes a second upload started within its 800 ms window; abandoning an upload refuses `.` and `..` like uploading does; upload positions and `Content-Length` must be whole numbers; and a CasaOS migration request with no body no longer crashes

---

## v0.12.0 — 2026-09-20

The file manager gets a way to reach the machine's other disks, a filter for the folder
in front of you, and the end of a move that reported its own success as a failure.

### Bug fixes
- **A completed move was reported as a failure, and the next paste then really did fail.** `rsync --remove-source-files` deletes the files it transfers, so after a single-file move there was nothing left for the follow-up cleanup to remove; without `force` that `rm` threw `ENOENT` and the move was reported as "Move succeeded but source cleanup failed". The handler then returned, so no `ok` was ever sent — and the client clears the cut clipboard only on `ok`. The clipboard therefore survived a move that had in fact completed, and pasting again asked rsync for files that no longer existed, which surfaced as "Move failed with exit code 23". Two error messages, one successful move, the file at its destination the whole time
- **A multi-file move stopped at the first problem** and reported success, leaving every later item unmoved. Copy and move now name a source that has gone missing — a clipboard can outlive the files it points at, through a second tab or a move made by other means — and carry on with the rest of the batch
- **A failed batch no longer ends in `ok`.** Letting it through would clear the cut clipboard after a cleanup that failed, presenting a duplicate, still present at the source, as a completed move
- **The `cp` fallback's cleanup was unguarded**, so its exception reached the batch-level handler, whose `finally` ended the stream and took the remaining sources with it

### New features
- **Drive quick-access in the file manager's right panel.** Every drive and partition, each with its own usage bar, the current one highlighted, and a click to go there. It replaces a widget that showed usage for one disk only — whichever held the current directory, which is a readout rather than a way to reach a second disk or a thumbdrive
- **Filter for the current folder** — narrows the listing by name as you type, with a match count and Esc to clear. Deliberately not recursive: the listing is already in hand, so it stays instant, where descending would need the server and an unknown amount of walking

---

## v0.11.0 — 2026-08-26

macOS and Apple Silicon become a supported platform. Everywhere the host OS genuinely
changes the implementation now sits behind a provider, rather than a `process.platform`
check at the call site.

### New features
- **macOS support, Apple Silicon and Intel.** Four binaries are published — `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64` — and Bun cross-compiles all of them from one runner. The installers detect the platform and install a LaunchDaemon or a systemd unit accordingly. macOS reports `arm64` where Linux reports `aarch64`, which is where both installers previously died
- **Provider paradigm.** `src/lib/providers/` holds the four places the OS changes the mechanism, not merely the binary name: **shares** (smb.conf / Open Directory), **service** (systemd / launchd), **ports** (`ss` / `lsof`), **metrics** (`/proc` / `os.cpus` + `vm_stat`). `zip`, `unzip`, `rsync`, `ffmpeg`, `cp`, `mv`, `du` and `docker` are deliberately *not* providers — identical flags on both platforms, so a wrapper would remove no decision. What they needed was a check that they are installed at all
- **Native macOS file sharing.** macOS ships `/usr/sbin/smbd`, but it is Apple's SMBX, **not Samba**: it never reads `smb.conf`. `which smbd` succeeded, so shares were written, reported as created, and silently served nothing. `AppleShareProvider` drives `/usr/sbin/sharing` instead, so nobody installs Homebrew Samba to share a folder. Providers report a `capabilities` set and the UI renders against it, rather than accepting a value the backend will drop
- **`--doctor` reports the host, the service and the address** — platform, kernel, cores, RAM, run mode, privilege, then the service with its pid and boot state, then the URL to open. Installed as a service the binary offered no other way to ask whether it was running

### Bug fixes
- **Docker was unreachable on macOS.** The socket path was hardcoded to `/var/run/docker.sock`, and Docker Desktop, OrbStack, Colima and Rancher each put it under the user's home. It is now discovered: as a root daemon anpan-os scans `/Users` and connects to a socket it does not own — root bypasses the mode-0660 check — and exports `DOCKER_HOST` so `docker compose` uses the same socket the API client found, rather than doing its own lookup and failing
- **The stats endpoint threw on macOS**, which has no `/proc`. CPU now comes from `os.cpus()` tick deltas and memory from `vm_stat`. `os.freemem()` is unusable there: macOS treats nearly all unallocated memory as file cache, so the gauge would sit at 95% permanently
- **`df` was silently misparsed.** macOS appends inode columns, so the mount point was being read from the `%iused` field. `-P` fixes the format at six columns on both platforms. APFS volumes are also grouped by container — a stock Mac reported twelve rows for one disk, each claiming the full total
- **A container without a compose label could not be deleted, and the API said it worked.** Stacks are listed by compose project *or* by container Id, but deletion resolved only the compose case — so those entries matched nothing, removed nothing, and returned `200`. Resolution now mirrors the listing, and an empty match is a `404` unless anpan-os holds a metadata row
- **The database opened at import time**, before its directory existed, taking down even `--version`. It never surfaced on Linux because the installer creates `/var/lib/anpan-os` first
- **The doctor counted Linux-only tools as missing on macOS**, reporting a healthy Mac as three tools short and exiting non-zero. Not-applicable is now distinct from missing
- **Tool availability asked the wrong question** — whether a tool was *defined for this OS*, never whether it was installed. On macOS, Docker, ffmpeg and Samba are all third-party and commonly absent. Results are cached; `rsync` was previously probed on every file copy
- **Self-update would have overwritten Bun.** It replaces `process.execPath`, which under `bun run src/index.ts` is the Bun runtime. Now gated on build mode — not on the executable's name, since a compiled binary can be renamed and `bun` cannot. The replacement is also atomic: the download is staged beside the target and renamed, because `mv` across filesystems is copy-then-unlink and a crash part-way left a half-written executable where the service starts from
- **Port 5000 collides with AirPlay Receiver**, which is on by default on Apple Silicon and holds 5000 and 7000 through Control Center. Its port cannot be changed, so a fresh macOS install could never bind. The installers probe before writing the config, keep 5000 wherever it is free, and record why in both the output and `config.toml`. A port held by anpan-os itself is not treated as a conflict — otherwise re-running the installer would migrate a running service to a different port

### Tooling
- **CI runs the test suite for the first time.** The only workflow fired on release publish and ran typecheck and build, never the tests — which is why eleven Linux regressions introduced during this work went unnoticed until the suite was run by hand in a container. `ci.yml` runs typecheck and tests on `ubuntu-latest` **and** `macos-latest` for every pull request, plus a build job checking all four targets exist. The macOS runner has no Docker, which is deliberate: the suite must pass without it
- **The Docker image had never built.** `COPY --from=builder /build/dist ./dist` has been in the Dockerfile since the initial commit, but `build.ts` has never produced a `dist` directory, so every `docker build` failed at that line. Nothing noticed because the compiled binary embeds the frontend. With that fixed the image built and immediately died — architecture was read from `TARGETARCH`, which resolved to its `amd64` default, so an arm64 image shipped the x86-64 binary. Selection now comes from `uname -m`, which cannot disagree with the image it is building

---

## v0.10.0 — 2026-08-23

### Bug fixes
- **A fresh install created no tables at all.** The migrator read its SQL from a `drizzle/` folder beside the working directory. That folder exists in a source checkout and never in a deployment: the binary is a single file in `/usr/local/bin` run with `WorkingDirectory=/var/lib/anpan-os`. Every migration was therefore skipped, and the empty directory was reported as "No migration files found" — indistinguishable from healthy. The first query then failed with `no such table`. Migrations are now imported as text and compiled into the binary, from a manifest generated out of `drizzle/` at build time so it cannot drift from the folder it mirrors. Verified by deleting the `.sql` files and running the binary from an unrelated directory
- **The Docker image update checker reported no updates, and would have been wrong if it had ever finished.** Two independent faults, both measured on a real host. It was *too slow to complete* — `docker manifest inspect --verbose` takes 18–49 s per image, so a 46-image sweep never reached the end before the SSE stream died. And it *compared incomparable digests*, reading a per-platform manifest digest against the index digest Docker records locally; for any multi-arch image those can never be equal, so a completed sweep would have flagged everything as outdated. Replaced with the registry HTTP API — token via `WWW-Authenticate` discovery, then `HEAD` the manifest and read `Docker-Content-Digest`, which is the index digest and therefore comparable. **45 images now take 8 seconds**
- **Image counts disagreed with every other tool.** The summary reported a single figure from `/info` — 192 image records including intermediate layers, against `docker images`' 132 rows and 113 distinct images. Those are *sources*, not categories. The panel now reports `total` split into `active`, `dangling` and `unused`, which sum to the total
- **Closing the tab left copies running.** `/copy` and `/move` now terminate whichever subprocess is in flight (rsync, its `cp` fallback, or `mv`) rather than leaving it going with nothing reading its output

### New features
- **The update checker is a background job.** The sweep used to belong to an HTTP request, so closing the tab cancelled it. It now belongs to the server: results are written to SQLite as each lands, routes only subscribe, and a reload shows real progress. Single-flight with an atomic force-restart; opportunistic scheduling where the dashboard asks on mount and the *server* decides on staleness, so several tabs cannot each trigger work; per-stack checks from the stack tile menu; 20 s per image, a 10-minute run watchdog, and runs left `running` by a killed process marked interrupted on boot
- **Updates menu** — Check all / View report / Cancel, with live `12/45` progress, and a report showing what a bare badge could not: skipped digest-pinned images, registries that refused, and how long each update has been waiting. Stored results can be purged, refused server-side with 409 while a check runs
- **Disk cleanup panel** — reclaimable space by category, with destructive categories held apart from safe ones and the headline total counting only the safe ones. Every prune names its category twice, once to select and once to confirm
- **Bind paths on stack delete** — per-path checkboxes, unchecked by default, refusing shared roots, personal libraries, symlink escapes, and any path that contains or sits inside another stack's data
- **Private registries** reuse `~/.docker/config.json`; credentials travel only to the registry's own host over HTTPS

### Security
Both predate this work — they arrived with the launch-URL code:
- **`javascript:` URLs could reach the dashboard.** `scheme` was taken verbatim from stack metadata, which is user-editable and also populated by CasaOS imports, and the result is used as an anchor `href`. Restricted to http/https
- **Addresses could smuggle a different host.** `good.com@evil.com` built `http://good.com@evil.com/`, which browsers resolve to **evil.com** — a tile that looks trusted and navigates elsewhere. Authorities containing `@ / ? #` are now rejected, as are malformed IPv6 literals and out-of-range ports

### Improvements
- **The migrator refuses rather than guessing.** It exits if the binary carries no migrations, if the database has more applied than the build knows about, or if an applied migration does not match the build at its position — compared by both content hash and journal timestamp, since either alone can collide. A journal whose timestamps are not strictly increasing is rejected at generation *and* before migrating, because Drizzle resumes from the newest timestamp and would silently skip an entry
- **Concurrent starts are safe.** Materialise, preflight and migrate are held under one cross-process lock keyed by PID *and* process start time, so a recycled PID cannot deadlock every future start. Reclaiming an abandoned lock is itself serialised, since two waiters agreeing a lock is dead could otherwise delete each other's replacement. `PRAGMA journal_mode = WAL` is retried: it needs exclusive access and SQLite does not run the busy handler for it, so a `busy_timeout` does not cover it and simultaneous first starts died there. Eight processes racing one abandoned lock now give one migrator, 16 applied migrations and no crashes
- Show/hide dotfiles in the file browser
- Toasts moved below the top bar; a raw `alert()` replaced with a proper toast

### Dependencies
- **TypeScript 7.0.2**

---

## v0.9.0 — 2026-08-12

### Bug fixes
- **Files with non-ASCII names returned 500** — the download route put the raw filename in `Content-Disposition`, whose value must be printable ASCII, so the response threw before any bytes were sent. Any file whose name was not plain ASCII failed to download *and* failed to preview. The header now carries a sanitised `filename=""` plus RFC 6266 `filename*=UTF-8''…`, so browsers still save under the original name
- **Audio and video could not be seeked** — dragging the scrub bar either restarted playback or did nothing. The route relied on Bun's implicit range handling for file-backed responses, which does not survive this plugin: the response arrived with no `Content-Length` and no `Accept-Ranges`, and a range request was answered `200` with the entire file. A browser treats that as non-seekable. Range is now served explicitly, including suffix (`bytes=-500`) and open-ended (`bytes=100-`) forms, with `416` for an unsatisfiable range and a plain `200` for a malformed one
- **Legacy audio MIME types** — Bun reports `audio/x-flac`, which Firefox will not decode. `x-flac`, `x-wav`, `x-m4a` and `x-aac` are mapped to their registered names
- **Previews were served as attachments** — `Content-Disposition: attachment` asks the browser to save rather than render. Previews now request `inline`; the Download action is unchanged

### New features
- **Show/hide dotfiles in the file browser** — toolbar toggle, remembered across sessions, with the count of hidden entries in its tooltip. Select-all is scoped to visible entries, and hiding drops any selected dotfile, so a selection can never include a file that is not on screen
- **FLAC → MP3 conversion** — single file or a whole album folder, at 320k CBR with `-map_metadata 0` so tags carry over instead of the track arriving untagged. Live progress; folder conversion skips files whose `.mp3` already exists, so an interrupted run resumes rather than repeating work
- **Audio metadata panel** — album art, tags and a technical line (`FLAC · 24-bit · 96 kHz · stereo · 3:34 · lossless`) beneath the preview player
- **ID3 tag editor** — edit title, artist, album, genre, year and track on MP3s. Writes merge into the existing tag, so embedded artwork and frames the form does not expose survive an edit
- **Online metadata lookup** — iTunes with a MusicBrainz fallback, **off by default** behind `files.metadata_lookup`. It is the only route that sends user data to a third party, so it stays off until explicitly enabled
- **Copy tags between files** — including artwork; track number is excluded, since it identifies a position within an album

### Security
- **Embedded artwork is no longer served with the MIME declared inside the file.** That value is attacker-controlled — a crafted track can claim `text/html` — and the route is same-origin and cookie-authenticated, so it would have rendered that markup in the app's own origin. Only recognised image types pass through; anything else is served as binary, with `X-Content-Type-Options: nosniff`
- **Fixed a deadlock in SSE streaming** affecting compose operations as well as the new audio ones. `StreamAggregator.push()` checked buffer capacity but not whether the stream had ended, so a producer woken by `end()` while the buffer was full re-queued itself onto a queue nothing would drain again — hanging forever and holding its subprocess and pipes open

### Improvements
- The Docker image update checker no longer appears in the Files page top bar, where it has nothing to act on
- Media previews declare `preload="metadata"`, so a duration and a usable seek bar exist before the first play rather than only after playback starts

### Dependencies
- **TypeScript 7.0.2** — the native compiler. Typechecks the codebase with no changes required; `types: ["bun"]` was already set, which is the notable v6 → v7 break. `typescript` is now consistent across `devDependencies`, `peerDependencies` and `overrides`, which is what actually decides the version `tsc` runs
- lucide-react 1.28.0 → 1.31.0
- **music-metadata** for reading tags (handles FLAC, so a file can be inspected before conversion) and **node-id3** for writing them. `node-taglib-sharp` was rejected despite being more capable: LGPL-2.1 does not sit well with shipping a single statically-bundled executable
- **ffmpeg** is now a registered external tool and appears in System Doctor with an install hint

---

## v0.8.2 — 2026-08-01

### New features
- **Docker summary bar on the dashboard** — a host-wide totals row above the grids: stacks, containers with running/stopped/paused, healthy/unhealthy counts, volumes, images, CPU count and total RAM
- **`GET /api/docker/summary`** — backs the bar from three concurrent daemon calls: the container list (which alone yields stack count, container states and health), `/info` for images/CPU/memory, and the volume list

### Design notes
- The summary bar is deliberately separate from the per-section header counts. Those follow the search filter and describe what is on screen; everything in the bar is a fact about the host and cannot follow a filter — combining them would make both ambiguous
- Container states are read from the container list rather than from `/info`, whose counters are maintained separately and can disagree with the list mid-transition. Sourcing them together keeps every number in the bar describing the same instant
- A failure of `/volumes` or `/info` degrades those fields to zero rather than failing the whole summary, and a 502 keeps the last good values rather than blanking the bar
- Health is only reported by containers declaring a `HEALTHCHECK`, so those counts never sum to the container total; healthy, unhealthy, starting and paused are each shown only when non-zero
- The bar renders nothing until the first poll lands — a row of zeroes on first paint reads as a broken host rather than as "not loaded yet"

### Accessibility
- Summary bar metrics carry screen-reader labels. Several render as a bare number whose meaning comes only from icon colour, which alone announced as "45, 0, 14"; icons are marked decorative so the svg is not announced in place of the label

---

## v0.8.1 — 2026-08-01

### New features
- **Section counts on the dashboard** — headers now read `Docker Stacks (12 running · 3 stopped)` and `External Apps (8 links)`. Counts follow the search filter, so they always describe what is on screen, and `partial` stacks (some services up, some down) are counted separately and shown only when non-zero rather than being misfiled as running or stopped

### Installer
- **Re-running the installer is now a no-op when nothing changed** — the `.sha256` asset is fetched before the binary, so an already-current host transfers ~85 bytes instead of ~95 MB, and the service is neither stopped nor restarted. Comparing hashes rather than version strings also covers dev builds and hand-copied binaries
- **The systemd unit is written only when its contents differ**, so `daemon-reload` and the restart are skipped on an unchanged install — while a service that was down is still started
- **`--release TAG`** installs a specific release instead of the latest. Installing an older tag is detected as a rollback: it warns that config and database are not downgraded, and confirms with a default of *no*
- **`--list`** shows available releases with dates, marking which is latest and which is installed. Runs without root
- **`--yes` / `--force`** for automation and forced reinstalls
- **Shows the installed version, the target version, and the release notes** before doing anything, condensed to a single status line such as `Update: v0.7.0 → v0.8.0`
- Fixed the installed-version parse: the binary prints a `Run mode` banner before the version line, which the old field-based parse reported as `Run`

### Documentation
- README documents the installer options and the rollback caveat, and gains a CLI section — `--doctor`, `--compose-doctor`, `--compose-repair` and `--reset-user` were previously undocumented

---

## v0.8.0 — 2026-08-01

### Bug fixes
- **CasaOS migration left containers bound to the old compose file** — migration ran plain `docker compose up -d`, which only recreates containers whose service definition changed. Containers that happened to be identical kept the labels of the CasaOS file, so a migrated stack stayed split across two compose sources and, once the CasaOS file was deleted, pointed at a path that no longer existed. Migration now deploys with `--force-recreate`
- **Ordinary deploys can now heal the same drift** — `docker compose up` gains `--force-recreate` automatically when a stack's containers are found to come from a compose file other than the managed one. Stacks with no drift still restart only the services that actually changed

### New features
- **Compose source doctor** — reports, per stack, which compose file each container was actually created from, flagging containers anchored to a foreign or deleted path
- **Compose repair** — re-anchors a stack onto the managed compose folder by recreating its containers; adopts a stray compose file into the managed folder when the managed copy is missing. Volumes and networks are preserved; containers restart
- **Orphan guard on repair *and* migration** — both refuse to run when `--remove-orphans` would delete a running service that the compose file does not define, naming the services that must be merged first
- **Split stacks are never partially adopted** — when a stack's containers come from two or more compose files, adoption refuses and lists every path instead of copying one arbitrary file into the managed folder as if it described the whole stack
- **External stacks require explicit intent** — repairing a stack wholly owned by another tool would take it over and restart every container, so it now needs `?adopt=1` rather than being reachable by stack name alone
- **Doctor dialog "Compose paths" check** — new row in System Doctor; opens a Compose Sources dialog listing drifted stacks, their containers, and the offending paths, with repair available per stack
- **`GET /api/compose/compose-sources`** and **`POST /api/compose/stacks/:name/repair`** (SSE log stream) back the dialog
- **CLI: `--compose-doctor`** (add `--all` to include healthy stacks) and **`--compose-repair <stack…> | --all`** for the same workflow from a terminal

### Robustness
- Compose paths are compared in canonical form — a symlinked or non-canonical compose folder no longer reports every healthy stack as drifted and force-recreates on every deploy
- Repair and migration kill the `docker compose` subprocess when the client disconnects; previously the stream producers suspended forever once the buffer filled, leaking the subprocess, its pipes and the log writer for the lifetime of the server
- Compose Sources dialog ignores out-of-order responses, so a slow earlier scan can no longer overwrite a newer one
- A full scan checks each distinct compose path once instead of spawning a `sudo -n test -f` per container

### Tooling
- **`install-local.sh`** — builds the current working tree and installs it over the systemd service, matching the layout `install.sh` produces. For testing changes under a real production run (root, systemd, real Docker socket) instead of `bun run dev`. Supports `--skip-build`, `--no-typecheck`, `--no-follow`; refuses to run as root; verifies the service is actually active afterwards and dumps the journal if not
- **`BUILD_TARGETS` env filter in `build.ts`** — build a single architecture instead of all of them; the clean step now removes only the artifacts being rebuilt, so a filtered build no longer wipes the other architecture's binary

---

## v0.7.0 — 2026-06-12

### New features
- **Docker image update checker** — one-click check of all running and stopped compose containers for available image updates; compares local vs remote digest via `docker manifest inspect`
- **Per-stack update badge** — amber ↑ badge on the stack tile when a newer image is available
- **TopBar "Updates" button** — live spinner while checking; click to cancel; amber count badge opens the updates dialog when results are ready; auto-check runs on dashboard mount
- **Mass update dialog** — select which stacks to update, then pull+redeploy them sequentially; live log stream per stack; shows success/failure summary when done; Cancel button aborts the current pull and clears the remaining queue
- **Update check SSE endpoint** — `GET /api/docker/update-check`; streams `checking`, `result`, and `done` events; cancels any previous check when a new request arrives; surfaces docker errors as SSE error events

### Improvements
- Update checker kills spawned `docker inspect` / `docker manifest inspect` subprocesses immediately on abort — no orphaned processes
- 5-minute per-stack timeout guard in the mass update dialog prevents a hung SSE stream from blocking the queue indefinitely
- `checking` spinner state clears correctly if the SSE stream ends without an explicit `done`/`error` message

---

## v0.6.1 — 2026-06-05

### New features
- **File browser config dialog** — configure the file browser via a new settings dialog (⚙ button in the toolbar):
  - **Custom start path** — set the directory the browser opens to instead of defaulting to root
  - **Persist last visited path** — automatically resume where you left off on the next visit; falls back to start path or home if the saved path becomes inaccessible
  - **Bookmarks** — pin directories for quick access; full management (add, rename, delete) in the config dialog

### Improvements
- **Bookmark chips bar** — scrollable pill row between toolbar and file list; active path highlighted in amber; hover reveals × to remove instantly; gear icon opens config dialog
- **Bookmark star button** — filled star in toolbar when current path is bookmarked (click to remove); outline star opens a name popover to add; popover dismisses on click-outside or Escape
- Bookmark paths and start/last path validated against the allowed file root on save (prevents out-of-root entries persisting in config)
- `updateLastPath` debounced (500ms) to coalesce rapid navigation saves
- Config save rolls back optimistically-applied state and shows an error toast on API failure

---

## v0.6.0 — 2026-06-04

### Fixes
- **Auth broken behind HTTP reverse proxy** — session cookie had the `Secure` attribute set based on whether the backend had TLS enabled, not on whether the *client-facing* connection was HTTPS. When Nginx Proxy Manager (or any other proxy) terminates TLS and forwards plain HTTP to anpan-os, browsers silently discarded the `Secure` cookie — login appeared to succeed but all subsequent XHR returned 401. Fixed in `setSession()` (routeAuth + routePasskey): `Secure` is now derived from `X-Forwarded-Proto`, falling back to `config.tlsEnabled` for direct connections
- **`tokenVersion` null mismatch — all API calls 401 after login** — `requireActiveSession` and `authGuard` compared `payload.tokenVersion` (always `0` for users created before the `tokenVersion` column was added) against `user.tokenVersion` from the DB (which is `null` for those users). `0 !== null` caused every request to fail with 401. Fixed by normalising the DB value with `?? 0` in all three comparison sites (`authGuard.ts`, `routeAuth.ts` × 2)

### New features
- **CLI arguments** — `anpan-os --version` / `-v` prints the version and exits; `anpan-os --help` / `-h` prints usage, lists all flags, and shows the root requirement note
- **`bun run deploy` script** — builds the binary from source and installs it to `/usr/local/bin/anpan-os` then restarts the systemd service; useful for local development without a GitHub release

### Improvements
- CLI argument parsing extracted to `src/cli-parser.ts` (`CliResult` discriminated union + `parseCli()`) — easy to extend with future flags
- `install.sh` shows a download progress bar (`curl --progress-bar`) instead of running silently
- README: root requirement (`sudo`) documented in Requirements section and Install warning; dev commands updated to `sudo bun run dev`; config path corrected to `/var/lib/anpan-os/`

---

## v0.5.1 — 2026-05-28

### New features
- **`disable_login_method` config** — add `disable_login_method = ["form"]` (or `["passkey"]`, or both) to `[auth]` in `config.toml` to selectively block login methods at the API level; blocked endpoints return 403 regardless of input
- **`GET /api/auth/methods`** — new public endpoint returns `{ form: boolean, passkey: boolean }` so the UI knows which login methods are active
- **Login UI adapts to config** — login form hidden when `form` is disabled; passkey button hidden when `passkey` is disabled; "Add passkey" menu item in TopBar hidden when passkey is disabled; PasskeySetupPage auto-skips when passkey is disabled

### Security
- Admins can harden a production instance to passkey-only login (`disable_login_method = ["form"]`) after completing initial setup, eliminating the credential-guessing attack surface on the password endpoint

---

## v0.5.0 — 2026-05-28

### New features
- **Configurable `sameSite` cookie** — add `session_same_site` to `[auth]` in `config.toml` (default `strict`; set `lax` for multi-hostname LAN access where the app is opened from both an IP and a DNS name)
- **App Store TopBar** — App Store page now shows the shared TopBar so users can navigate back to Home without reloading
- **Version badge & VersionDialog** — version number moved to the right side of TopBar as a clickable badge; opens a dialog showing current version, release notes fetched from GitHub, and an update button
- **Self-update endpoint** — `POST /api/system/update` downloads the latest release binary, verifies its SHA256 checksum, replaces the running binary, and restarts the service; `GET /api/system/update-check` returns the current/latest version and whether an update is available
- **SHA256 release artifacts** — CI now generates and uploads `.sha256` checksum files alongside each release binary; `install.sh` verifies the checksum before installing
- **App Store streaming** — apps load progressively as each repository resolves (SSE); the grid populates incrementally instead of waiting for all repos to finish
- **App detail: zoomable screenshots** — screenshot thumbnails open a full lightbox with zoom, pan, and prev/next navigation via viewerjs
- **App detail: Developer & Release section** — shows version, last updated date, collapsible release notes, and link chips (Website, GitHub, Support, Docs) sourced from the compose file's `x-casaos` metadata

### Improvements
- Screenshots section appears above the About text in the app detail dialog

### Fixes
- `updatedAt` YAML date fields (parsed as JavaScript `Date` objects by the YAML library) no longer crash the app detail dialog; rendered as a human-readable locale string

---

## v0.4.1 — 2026-05-27

### Fixes
- **Store page crash** — App Store no longer freezes with "Maximum update depth exceeded"; root cause was Zustand object-literal selectors in `AppDetailDialog` and `RepoManagerDialog` creating new references on every render; fixed with `useShallow`
- **Repo Manager toggle thumb** — switch thumb was rendering outside the track due to missing `left` anchor on the `absolute` span; fixed with explicit `left-0.5`
- **Repo Manager backdrop** — added `disableBackdropClose` to prevent accidental dismissal
- **Dev mode error messages** — `NODE_ENV=development` now enables non-minified React with full error messages; production keeps `development: false` to avoid Bun's file-watcher WebSocket triggering dialog reloads on SQLite WAL writes

---

## v0.4.0 — 2026-05-27

### New features
- **Browse Mounted Volumes** — navigate directly to a stack's host bind-mount path in the file manager; shows a picker dialog when a stack has multiple mounts
- **Batch delete** — select multiple files/folders in the file manager and delete them all at once
- **One-click install script** — `install.sh` for curl-pipe installation on any Linux x64/arm64 machine
- **System-level deployment** — anpan-os now runs as a systemd service under `/usr/local/bin/anpan-os` with config at `/var/lib/anpan-os`
- **Samba: Migrate to AnpanOS** — one-click migration of external (CasaOS-managed) Samba shares into anpan-os management; automatically removes the share block from the source conf file to prevent duplicate `[SectionName]` entries
- **Samba: Guest access toggle** — per-share `guestOk` boolean (default enabled) controls `guest ok = Yes/No` in smb.conf; fixes Windows credential prompt for anpan-os-managed shares
- **Samba: Edit share dialog** — edit comment, read-only, and guest access settings on existing managed shares without recreating them
- **Samba: Comment field in Add Share** — auto-fills as `"AnpanOS share {name}"` and updates as you type the share name; editable before saving

### Improvements
- Binary is now fully self-contained — no `dist/` folder needed alongside the executable; HTML/CSS/JS bundled directly into the binary via Bun's HTML import
- Switched database driver from `@libsql/client` (native addon, incompatible with standalone binary) to `bun:sqlite` (built into Bun runtime)
- Default config directory changed from `$HOME/.anpanos` to `/var/lib/anpan-os` for system-wide installs
- Removed unused `routeAppBinary` static-file plugin
- `disableBackdropClose` on all editing/detail dialogs — Add Share, Edit Share, Chmod, file text editor, Info, Archive, Doctor, Docker Hub, Samba Manager — prevents accidental data loss from mis-clicks

### Fixes
- `Promise.allSettled` in batch delete ensures all items are attempted even if some fail
- File manager `initialize()` always called on mount; pending path cleared via store action instead of direct mutation
- `setPendingPath` accepts `null` to allow clearing the pending navigation path
- Samba share list deduplicated by name — anpan-os-managed shares no longer also appear in the External section
- Symlink-safe include-path comparison via `realpath()` prevents anpan-os's own conf from being parsed as an external share

---

## v0.3.0 — 2026-05-17

### New features
- **Migrate from CasaOS** — one-click migration of CasaOS-managed stacks to anpan-os managed compose files

### Improvements
- Origin badge on stack tiles distinguishes managed vs CasaOS stacks
- Migration dialog streams live progress via SSE

---

## v0.2.0 — 2026-05-17

### New features
- **App Store** — browse and one-click install apps from any CasaOS-compatible GitHub repository; manage multiple repos; search, filter by category and source; auto-resolves default branch, 10 s fetch timeouts, canonical URL deduplication
- **Samba share management** — add, edit, and remove Samba shares with SQLite as the source of truth; always-visible button, disabled when `smbd` is absent
- **Guided Compose Editor** — Monaco-based YAML editor with syntax highlighting, template picker, in-place edit, and live install log streaming
- **Live container logs** — per-tab real-time log streaming for running containers, with abort-on-unmount
- **Port scanner** — dialog to scan host ports and identify listening services
- **External app bookmarks** — new dashboard section to pin arbitrary web app links alongside managed stacks
- **File manager enhancements** — copy / cut / paste, info panel with metadata, recursive folder-size calculation
- **Guided chmod / chown UI** — permission and ownership editor with human-readable mode display
- **WebAuthn passkeys** — register and authenticate with platform authenticators alongside password login
- **Change password** — in-app password change with session refresh
- **Compose templates** — built-in starter templates selectable from the guided editor
- **Pull & update** — one-click image pull and stack redeploy from the stack actions menu
- **TopBar menu** — collapsible navigation with Doctor dialog (binary dependency checker) and disk usage widget

### Improvements
- SSE install/deploy streams cancelled cleanly on component unmount; close blocked during active operations
- Toast notification system for async action feedback across the whole UI
- ARIA roles and labels on interactive components (switches, icon buttons, dismissible banners)
- Eden Treaty async-generator streams replace raw `fetch` SSE in the frontend
- Bounded `StreamAggregator` with backpressure prevents memory growth on large log outputs
- Session token refreshed automatically after password change

### Fixes
- Guard against missing Docker binary; filter leading slash from container names
- Reject stale pre-rotation tokens in Docker Hub handlers
- Normalise trailing slash in file manager Up button path
- `resolveBins` filters unsupported platforms; returns `Partial<Record<ToolId, string>>`
- `withDockerHubAuth` wrapper extracted to eliminate repeated auth guard duplication

---

## v0.1.0 — initial release

- Docker Compose stack dashboard (install, start, stop, restart, delete)
- File manager (browse, upload, download, rename, delete)
- System monitor (CPU, memory, disk, network sidebar widgets)
- CasaOS `x-casaos` metadata reader for installed apps
- JWT session login with bcrypt password storage
- Optional TLS via cert/key config
- Type-safe Eden Treaty API client

---

## Planned / ideas

- Stack resource usage (CPU/mem per container)
- Notification webhooks (Discord, ntfy)
- Multi-user support with role-based access
- App Store rating / community reviews
- Scheduled tasks (cron via UI)
- Backup and restore of compose + config
