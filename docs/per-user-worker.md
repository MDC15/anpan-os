# Per-user file worker

anpan-os runs as root. Two features write into folders that other users can write to:
archive extract/compress in the Files page, and env files in a stack folder. Done by root,
every name in such a folder is a possible trick: a symlink, a hard link or a renamed folder
swapped in between a check and a write turns root's write into a write anywhere. The code
grew a lot of hardening against that, and review kept finding more (ACLs lost on replace,
swaps of the workspace or the destination between check and use, a renamable macOS
workspace, the destination not bound at publication, a stack folder swapped during deploy).

The fix is to stop doing that work as root. When the folder belongs to another user, the
server starts a **file worker** running as that user, and the kernel's own permission checks
apply: any trick in the folder only gets its author what they could already do themselves.

Code: `src/lib/file-worker/` (`as-owner.ts` decides and dispatches, `client.ts` starts and
talks to the worker, `serve.ts` is the worker, `identity.ts` looks up and checks identities,
`protocol.ts` is the wire format).

## Who does the work

Decided per operation from the destination folder (the extract/compress destination, or the
stack folder), opened once and `fstat`ed:

| anpan-os runs as | folder owner | done by |
|---|---|---|
| not root (dev, tests) | anyone | the server itself: there is nothing to drop |
| root | another user (uid ≠ 0) | a worker as that user |
| root | root | the server itself, as before (see below) |

The worker runs as the owner's uid, the owner's **primary gid**, and **all of the owner's
supplementary groups**, looked up with `id -nu/-u/-g/-G` (NSS, so LDAP users work). The
name `id` returns is checked to lead back to the uid. A uid with no account (files made in a
container, a deleted user) runs as that uid with the folder's gid and no other group.

Reads that only feed the admin UI (reading an env file, listing) stay in the server: they
already refuse links (`O_NOFOLLOW`) and the admin can read anything anyway.

### Root's own folders

Still done in-process, and kept safe this way:

- **Linux**: the folder is opened once and every path below it goes through
  `/proc/self/fd/N`, which reaches the folder opened whatever happens to its name or the
  folders above it. The archive workspace is pinned the same way. This binds the
  destination at publication too.
- **macOS** (no such path): an archive job goes ahead only if nobody but root can change the
  destination's canonical path or any folder above it: each owned by root, not
  group/other-writable unless sticky, and carrying **no ACL at all** (`ls -lde`; an ACL could
  let another user rename names whatever the mode bits say). The job then works through that
  canonical path, never the path as given, which may be a link someone else can replace.
  Otherwise it is refused: "choose a folder a user owns". Env files in a root stack folder
  are written in-process with the link-refusing opens below.

## How identity is dropped

- **Linux: `setpriv`** (util-linux):
  `setpriv --reuid=U --regid=G --groups=g1,g2,… --no-new-privs -- <worker>`
  (`--clear-groups` when there are none). The identity is set before the worker is exec'd,
  so no line of the worker ever runs as root, and moving all of r/e/s uid off 0 clears the
  capability sets. `--groups` with the list from `id -G` rather than `--init-groups` so the
  worker can verify the exact list. `setpriv` ships in util-linux on Debian/Ubuntu/Fedora/
  Arch; on Alpine it is `apk add setpriv`. Missing, a job in another user's folder is
  refused with that hint (fail closed); `anpan-os --doctor` lists it, looked up on the same
  system PATH the launcher uses (`/usr/bin:/bin:/usr/sbin:/sbin`).
- **macOS: in the worker.** No setpriv. The worker starts as root, reads its first line,
  then calls `initgroups(name, gid)` (or `setgroups([gid])` for an unknown uid),
  `setgid(gid)`, `setuid(uid)` before doing anything else. On macOS credentials belong to
  the process, not the thread, so this covers Bun's helper threads too. On Linux they are
  per-thread, so the worker refuses to drop itself there.
- Considered and not used:
  - `node:child_process` `spawn({ uid, gid })`: libuv drops *all* supplementary groups
    (`setgroups(0)`), so a user who reaches a folder through a group would be refused.
  - `runuser`: Linux-only, goes through PAM (session modules, logging) for every operation.
  - `sudo -u` on macOS: depends on sudoers and logs every call.

**Verification (both platforms, always):** before touching anything the worker checks that
its real and effective uid/gid are exactly the target, that it holds no supplementary group
the target lacks (fewer is allowed: macOS caps the list at 16), and, for a non-root target,
that `setuid(0)` fails. On Linux it also reads `/proc/self/task/*/status` and checks every
thread's Uid/Gid/Groups and that CapPrm/CapEff are zero. Any mismatch: it does nothing and
says why.

## How the worker is started

Same binary, hidden mode: `anpan-os --file-worker` (must be the only argument; not in
`--help`). `process.execPath` in a compiled binary is the binary itself, installed
world-executable in /usr/local/bin; it reads no `.env`/`bunfig.toml` (build.ts), and starts
in `/`. From source it is `bun --no-env-file <project>/src/index.ts --file-worker`, started in
the project folder (the code reads package.json from there); source mode as root needs Bun
and the checkout readable by the target user.

The worker imports the same module graph as the server (imports in index.ts stay static).
Two import-time side effects are skipped in worker mode: `db/index.ts` opens an in-memory
database instead of root's (which the user could not open), and the "Run mode" banner is not
printed (stdout is the protocol).

**Environment scrubbing:** the worker gets only `PATH=/usr/bin:/bin:/usr/sbin:/sbin`,
`HOME=/`, `LANG=C.UTF-8`. Nothing of the server's environment (secrets,
`RUNTIME_CONFIG_DIR`, …) reaches it, and it needs none: it reads no config.

## Protocol

Newline-delimited JSON. Server → worker on stdin: a hello line
`{as: {uid,gid,groups,name}, drop, request}`, then `{"type":"cancel"}` or
`{"type":"commit-reply","ok":…}`. Worker → server on stdout: `step`, `log`, `commit`, and
exactly one final `result` (`{path}`) or `error` (`{kind: job|env|other, message, status?}`).
Errors come back as the same class the in-process code throws (`JobError`, `EnvFileError`
with its 404/422), so routes and the job system are unchanged. Requests: `extract`,
`compress`, `write-env` (with `keepBackup`), `recover-env` (with `discard`; see below). A
request carries at most an env file's new content; old content never crosses the protocol.

The worker runs as a user who may signal or (where ptrace is allowed) tamper with it, so the
server treats everything it says as untrusted: every message is shape-checked, lines are
capped at 8 MiB (counted in bytes, finished or not) and texts at 4,000 characters, non-protocol stdout lines are only logged,
and a result path outside the destination folder fails the job. Nothing the worker says
decides anything beyond the job's log, its commit and its outcome.

**Commit point:** jobs refuse a cancel once committed. The worker's `commit()` is a round
trip: it asks, the server runs the job's `commit()` (which throws if already cancelled), and
answers; only on `ok` does the worker publish.

**Cancellation:** a job abort sends `cancel`; the worker stops at its next check, clears its
workspace and answers "Cancelled". If it has not exited 30 s later (Bun.Archive cannot be
interrupted mid-call; or its user stopped it with SIGSTOP) it is SIGKILLed: it is before the
commit point by construction, so nothing was published, though a hidden `.anpan-*` workspace
may remain in the user's folder. End of stdin (the server went away) counts as a cancel, and
at the commit point as a refusal. Env file operations have a 30 s overall timeout.

**After the commit point** a cancel is refused, so a worker its user stopped there would hold
the one archive job slot for every user. The server arms a deadline when it answers a commit
`ok` (`workerTimings.postCommitMs`, 5 minutes; publishing is a rename or a link in the same
folder). Past it the worker is SIGKILLed and the job fails, not completes and not
"Cancelled", with "what it made may be incomplete: check the destination folder". A worker
that exits without an answer after its commit fails the job with the same warning.

## What changed in the hardening

Removed, because it existed only since root did the writing everywhere:

- The non-Linux **private workspace** (`RUNTIME_CONFIG_DIR/archive-work` or `$TMPDIR`) with
  its same-disk and ancestor-ownership checks, and the refusal when there was none. The
  workspace is now always a 0700 hidden folder in the destination. This also lifts the macOS
  cross-disk refusal for folders users own.
- Env files no longer write a temp file and rename it over the target, which needed owner
  and mode carried over by hand and lost ACLs and xattrs. An existing file is written **in
  place** through an `O_RDWR|O_NOFOLLOW|O_NONBLOCK|O_NOCTTY` handle on a regular file with
  `nlink == 1` (a second hard link is refused), so owner, mode, ACLs and xattrs stay. The new
  content is written over the old, cut to length and fsynced; if that fails midway the old
  content is written back. The cost: an outside reader could see a half-written file for a
  moment (the job system keeps anpan-os's own Compose runs off a stack while its files are
  written). The "owner cannot be kept, refuse" path is gone with the rename.
- **A backup beside the file, made by the writer.** A write in place that is stopped part
  way (a worker killed at its 30 s limit, the machine gone) cannot undo itself. So before it
  touches the file, the writer (the worker as the owner, or the server for a root folder,
  through the held folder) saves what the file held in a hidden sidecar in the same folder,
  `.<name>.anpan-backup` (not ending in `.env`, so never listed or edited as an env file):
  created `O_CREAT|O_EXCL|O_NOFOLLOW`, 0600, the writer's own, its content a header
  (`anpan-env-backup/1 present <length>`, or `absent 0` for a file being created) and the old
  bytes, fsynced along with its folder entry. Only then is the file written; then the sidecar
  is removed (kept, for a deploy; below). The length tells a whole backup from one cut short
  while it was made, which is dropped: the file was not touched yet.
- **Recovery** (`recover-env`, or in-process `recoverEnvFile`) puts a sidecar back: its
  bytes over the file in place (same safe opens, `nlink == 1`), or the file removed for an
  `absent` marker; then the sidecar is removed. Safe to repeat. It refuses, reading nothing,
  a sidecar that is a link, not a regular file, has another hard link, or is not owned by the
  writer's own uid. Every byte is read and written by the owner's own process, so it
  discloses nothing the owner could not already read (a root-only file in their folder is
  never read for them), and since no content crosses the protocol, no size limit applies.
- **When it runs.** Changes to one env file are serialised in the server by a lock keyed by
  the held folder (dev:ino) and the name, taken *once* around a whole sequence (KeyedLock is
  not reentrant): the write, its check and any recovery happen in one hold, so a failed save
  can only ever put back what was there when *it* started, never undo a save that came
  between. Every write first recovers a sidecar left by a write that was never acknowledged.
  A plain save (the env file routes) that fails for any reason but a refusal
  (`EnvFileError`, decided before a byte is written) runs recovery; if that fails too, the
  error says the file may be partly written and is put back before the next change to it.
  A redeploy's writes keep their sidecars; its rollback runs recovery for each file it wrote
  (removing those it created), and once it has passed its checks it drops them (`discard`).
  The server reads nothing for a rollback: the deploy's old root-read env snapshot is gone.
- **The write is checked.** After a worker answers "done", the server reads the file back
  itself (`readEnvFileBytes`, the GET route's safe opens) and compares it byte for byte with
  what it asked for; a mismatch is a failed write (and runs recovery). This establishes that
  the bytes were there when read, not that they stay: the folder's owner can change their
  own file at any time after.

Kept as cheap defence in depth (they also still protect root's own folders):
archive index checks and limits, the single open of the archive, `openWithin`/`listWithin`
boundary checks, extraction into a 0700 workspace pinned via /proc, `sanitizeExtracted`,
no-replace publication (link / RENAME_NOREPLACE / O_EXCL copy), and for env files the
name check, `O_NOFOLLOW`, regular-file checks and `O_EXCL` creation of new 0600 files given
to the folder's owner where allowed.

Fixed along the way: a compress whose selection holds the destination could list (and zip)
its own workspace; the workspace is now made only after the walk and the opens.

## Behaviour changes to know

- In another user's folder, a compress reads the sources **as that user**: files they cannot
  read fail the job ("permission denied … anpan-os works in this folder as alice, the
  folder's owner"). Before, root read them and left a zip of them in alice's folder.
- An extract/compress or env save in someone's folder fails where that user could not do it
  (e.g. a read-only env file of theirs, or another user's file in their folder).
- Results in a user's folder are owned by that user (and their primary group, or the
  folder's group when it has the setgid bit).

## Not covered

- Shared folders where a *group* can write: the worker runs as the owner, so another member
  of the group could still redirect the owner's worker within the owner's rights.
- `docker-compose.yml` is still written by the server as root with `Bun.write`, which
  follows a link, in `runDeploy` and its rollback (`stack-ops.ts`); routing it through the
  worker like env files is a follow-up.
- A redeploy sent without `env` still starts from `.env` as the server reads it
  (`Bun.file`, which follows a link) and, when platform defaults are added to it, sends the
  result to the owner's worker as the new content. The write is refused for a link or a file
  the owner cannot write, but the bytes were in the request. Reading that base in the worker
  is a follow-up.
- Verified only as an ordinary user and on Linux: the uid switch itself has a root-only test
  (`sudo bun test tests/file-worker.test.ts`), and the macOS path is untested.
