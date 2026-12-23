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
  take the same check and go through the same canonical path, with the link-refusing opens
  below; a folder that fails it is refused ("give the folder to a user").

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
exactly one final `result` (`{path, content?, id?}`) or `error`
(`{kind: job|env|refused|other, message, status?}`). Errors come back as the same class the
in-process code throws (`JobError`, `EnvFileError` with its 404/422), so routes and the job
system are unchanged; `refused` is a worker that did nothing at all (it was not given a
request it understands, or is not who it was meant to be) and is raised as a
`WorkerRefusalError`. Requests: `extract`, `compress`, `write-env`, `remove-env` (with the
`id` of the file to remove; see Env files), and `read-env` (a bounded read as the owner; the
text comes back as `content`; a `write-env` result carries the `id` of the file it renamed
into place, checked to read as one). The worker reads at most `maxBytes` bytes and refuses a file
that is not valid UTF-8 (a byte-order mark is kept), so the text is exactly the file's bytes;
the server refuses a reply of more than `maxBytes` bytes counted as UTF-8. An env request's folder must be an absolute path (the server resolves
it once per sequence; a worker starts in `/`, where a relative one names another place), or
the request is refused. A request carries at most an env file's content to write, and nothing
the owner could not read is read by the server and sent to them. Archive limits are validated as finite
numbers from zero up (`extract_max_gb = 0.1` is 107374182.4 bytes, not a whole number);
uid, gid and groups stay whole numbers.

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

**Output is not waited for past a deadline.** A worker's stdout/stderr end with it, unless a
process it started holds a pipe open (its user can arrange that). A deadline, a cancel's kill
and a protocol error stop reading the pipes at once (`readLines` takes an abort signal and
cancels the stream), and a worker that has exited is given `workerTimings.drainGraceMs` (5 s)
to finish being read. The call settles only after the worker is reaped, as before, but a stray
process can no longer hold the call, and with it the one archive job slot, for ever. The
stray process itself is not ours to kill.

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

Kept as cheap defence in depth (they also still protect root's own folders):
archive index checks and limits, the single open of the archive, `openWithin`/`listWithin`
boundary checks, extraction into a 0700 workspace pinned via /proc, `sanitizeExtracted`,
no-replace publication (link / RENAME_NOREPLACE / O_EXCL copy), and for env files the
name check, `O_NOFOLLOW`, regular-file checks and `O_EXCL` creation of the temporary file.

Fixed along the way: a compress whose selection holds the destination could list (and zip)
its own workspace; the workspace is now made only after the walk and the opens.

## Env files

- **A save replaces the file whole, by rename.** The writer (the worker as the folder's owner,
  or the server for a root folder) looks at the name (`lstat`, in the held folder): nothing
  there, it creates the file; a regular file with `nlink == 1`, it replaces it; anything else
  (a link, a folder, a FIFO, a second hard link) is refused with nothing written. It writes a
  hidden temporary file beside it, `.<name>.anpan-tmp-<random>` (`O_CREAT|O_EXCL|O_NOFOLLOW`;
  not an env file name, so never listed, read or written as one), gives it the old file's
  permission bits (or 0600), writes and fsyncs it, renames it over the target, and fsyncs the
  folder. A reader sees the old file or the new one, never part of either; any failure before
  the rename removes the temporary file and leaves the target byte for byte as it was. Owner
  and mode are set on the open handle (fchown, fchmod), never by path.
- **Why a rename is enough now.** An earlier version of this branch wrote in place, with a
  crash-recovery sidecar beside the file, only so the file kept its owner while root did the
  writing. The worker runs *as* the folder's owner, so the file it creates and renames into
  place is already theirs.
- **The owner rule.** An existing file that belongs to another uid than the writer's is
  refused: "belongs to another user; change its owner first". A save never changes who owns
  a file. When the save would go to a worker, the server checks this itself first, from the
  file's metadata, so the new content of a file the owner may not have (a root-only `.env` in
  their folder) is never sent to the owner's process at all. A file its owner made read-only (0400) is refused too, before the temporary file is
  made ("is read-only; it was not saved"): the rename needs only the folder's rights, so the
  writer asks `access(W_OK)` of the file itself, as the worker (real uid the owner). Root, the
  server in a root folder, may write any file and saves it as before.
- **At most 1 MiB.** A save of more than 1 MiB of UTF-8 (`MAX_ENV_FILE_BYTES`) is refused with
  a 422 before anything is sent to a worker, from the save routes and a deploy alike: a
  redeploy keeps the old content of each file it changes, reads at most that much for it, and
  could never replace a larger file. The server itself, as root in a root folder, keeps whatever owner the old file had
  (fchown), as before workers; a group the writer cannot keep is refused the same way. A new
  file gets the folder's owner where the writer may give it.
- **ACLs and extended attributes are not kept.** The saved file is a new file, so an ACL or
  an xattr set on the old one is gone after a save (accepted: rare on env files).
- **Every save is checked.** After the writer answers, the server reads the file back itself
  (`O_NOFOLLOW`, at most the expected length plus one byte) and compares it byte for byte; a
  worker runs as a user who may tamper with it, so its "done" is not proof. A mismatch fails
  the save; nothing is undone (there is nothing half-written to undo). Changes to one env file
  through anpan-os are serialised by a lock keyed by the held folder (dev:ino) and the name,
  so a write and its read-back are not split by another.
- **A redeploy's rollback comes from memory**, as before #64. Before it writes, it reads what
  each env file it may change holds, as the folder's owner (`read-env`, at most 1 MiB; one it
  cannot read fails the deploy before anything is written, except an unsent `.env`, which is
  then left as it is), or notes that there was none. Rolled back, a file it replaced gets
  those bytes back by the same save; a file it created is removed (`remove-env`) only while it
  is still the file it made: the identity (`dev:ino:ctime`) the writer reports with its answer
  (an fstat of the handle it wrote through, after the rename), recorded before the server's
  read-back runs, so a created file whose read-back then fails (an I/O error, other bytes) is
  still removed; once the read-back succeeds, the identity it saw. Not the inode alone: a file
  removed and another made at once often gets the same inode back. The removal compares that
  identity with the file at the name: anything else there is left, and named under "Could not
  put back every file as it was; check these by hand", as is a created file whose writer never
  answered. A file the deploy replaced is written back only while the stack folder
  still belongs to the uid it was read as (taken from the folder held for the read, and
  checked on the folder held for the write, before any content is sent): a folder given to
  another user meanwhile does not get the old text sent to their worker, and the file is
  named under "check these by hand" instead. A `.env` a redeploy is not sent but builds on (the
  platform defaults added to it) goes by the same rule: written only while the folder still
  belongs to the uid it was read as, else the deploy fails before any of it is sent, and is
  rolled back. A redeploy writes an env file (`.env`, sent or built on, and `envFiles`) only
  when the text differs from what the owner's read found before the deploy; an unchanged one
  is left as it is (same inode, ACL and file mounts), with nothing to roll back for it. Writes refused before anything was written (an `EnvFileError`, a
  worker that never started, `WorkerUnavailableError`, or did nothing, `WorkerRefusalError`)
  are left out of the rollback.

## Behaviour changes to know

- In another user's folder, a compress reads the sources **as that user**: files they cannot
  read fail the job ("permission denied … anpan-os works in this folder as alice, the
  folder's owner"). Before, root read them and left a zip of them in alice's folder.
- An extract/compress or env save in someone's folder fails where that user could not do it
  (e.g. another user's file in their folder: "change its owner first").
- An env save is a new file renamed into place: its inode changes, and ACLs or xattrs on the
  old file are not kept. Mode and owner are. Two consequences of the new file:
  - **A folder's default ACL applies to it**, as to any file made there: in a folder whose
    default ACL grants another user access, the saved file grants it too, even if the old file
    had no ACL. Keep default ACLs off stack folders that hold secrets.
  - **A container that bind-mounts the env file itself** (`./app.env:/app/.env`, not through
    `env_file:`) keeps seeing the old file: a file mount holds the inode it was given. Recreate
    that service after a save (`docker compose up -d --force-recreate <service>`); a restart
    keeps the old mount. Env files read through `env_file:` or a folder mount are not affected.
- An env save over a read-only file, or of more than 1 MiB, is refused with a 422 and
  nothing written. Before, root wrote any file, and the size was not limited.
- A redeploy replaces only the env files whose text changes: one sent with the text it already
  holds is not written, so it keeps its inode and ACL (as before #64).
- A redeploy whose `.env` the folder's owner cannot read (or that is a link), and that is not
  sent one, fails when a bind folder it would create under the data root is missing and
  anpan-os's own environment does not set both `PUID` and `PGID`; its files are put back. A
  missing bind source with a dot in its name (`config.d`, `app.conf`) counts too: anpan-os
  never creates one, for any owner, as it may be meant as a file, but Docker would make it a
  folder as root. The error names them all, says to create a dotted one yourself, and gives
  the remedy: set `PUID`/`PGID` for anpan-os, or make the stack's
  `.env` a regular file (not a link: a link is refused however readable its target is) that
  the folder's owner can read, then redeploy. Before, Docker created them as root,
  which no later redeploy fixed.
- The env file editor refuses to open a file that is not valid UTF-8 (422), as a redeploy
  refuses to change one: shown with U+FFFD in place of each invalid byte, it would be saved
  back with other bytes. Before, it opened and saved it that way.
- Results in a user's folder are owned by that user (and their primary group, or the
  folder's group when it has the setgid bit).

## Not covered

- Shared folders where a *group* can write: the worker runs as the owner, so another member
  of the group could still redirect the owner's worker within the owner's rights.
- `docker-compose.yml` is still written by the server as root with `Bun.write`, which
  follows a link, in `runDeploy` and its rollback (`stack-ops.ts`); routing it through the
  worker like env files is a follow-up.
- A redeploy sent without `env` now reads the base `.env` as the folder's owner (`read-env`,
  no link followed, at most 1 MiB), and derives the platform defaults from that. A `.env` the
  owner cannot read, or a link, is left as it is (logged) unless the redeploy sends one. Its
  `PUID`/`PGID` are then not known, so **a missing bind folder under the data root stops the
  deploy** before Compose starts (it is rolled back, and the error names the folders, a missing
  source with a dot in its name among them, which anpan-os never creates itself), unless
  anpan-os's own environment sets both `PUID` and `PGID`, which Compose takes over `.env`
  anyway. Guessing `[apps]` from config.toml could give a new data folder to the wrong
  account, and leaving it to Compose would make it root's for good: a later redeploy never
  touches a folder that exists. Bind folders that exist are not affected. A redeploy that
  **sends** `env`, and the extra env files it sends, are read the same way, as the owner, to
  keep for the rollback; each is written, and checked by the server's own read-back, only when
  its text differs from that read. "The file already holds this" is so the owner's worker's
  word: a worker its owner tampered with could have a change skipped. That is the owner
  working against their own files (see below), which they can do at any time anyway.
- On a redeploy sent without `env`, the owner of new bind folders comes from the worker's read
  of `.env` (when no platform default has to be added, nothing is written or read back). A
  folder owner who tampers with their worker could so choose that owner without changing the
  file Compose reads. Not changed: the owner owns the folder and can put those `PUID`/`PGID`
  in `.env` itself, which is where the merge base took them from too; root only creates
  missing sources under the app data root, never anything that exists or lies elsewhere.
- **Deliberately out of scope for env files** (decided, to keep the design simple):
  - Chains of several failures: a rollback whose own writes fail is reported ("check these
    by hand"), not retried or recovered further.
  - The folder's owner tampering with their own worker or files: they can change their files
    at any time anyway. A tampered `read-env` answer only changes what a rollback of their own
    file puts back, what a redeploy without `.env` builds on, and whether a redeploy finds an
    env file unchanged and skips writing it.
  - Another writer racing a write in the owner's folder: a file changed between the
    redeploy's read and the rename is overwritten (and a rollback puts back what was read);
    a created file swapped for another between the identity check and the removal is removed
    by name (there is no unlink by handle). This needs write access to the owner's folder,
    the group case above.
  - A redeploy that creates an env file and fails after the worker renamed it into place, but
    before the worker's answer reached the server (its reply lost, the worker killed at its
    time limit), leaves that file: with no identity recorded, its rollback cannot tell it from
    a file someone else put there, so it is named under "check these by hand" rather than
    removed. Nothing is lost and it is reported. (A read-back that fails after the answer is
    covered: the identity in the answer is recorded first.)
  - The identity a `write-env` answer reports is the owner's worker's word: a tampered worker
    could name whatever file the owner put at that name instead, and a rollback would remove
    it. That is the owner working against their own files (above); the removal still checks
    the file at the name against the identity, so it never reaches another name or a link.
  - A write killed outright (its worker past its 30 s limit, the machine gone) can leave its
    hidden `.<name>.anpan-tmp-<random>` file in the folder. It is harmless and never listed;
    anpan-os does not sweep it, so remove it by hand.
  - A redeploy keeps the old content as text, so it refuses to change an env file that is not
    valid UTF-8 (read leniently, its rollback would write other bytes back) or that is larger
    than 1 MiB, which it could not keep. Nothing is written in either case.
  - A `.<name>.anpan-backup` left by an unreleased build of this branch is ignored: not
    listed, not acted on. Remove it by hand.
- A stray process a worker leaves holding its output cannot hold a call any more, but it keeps
  running as the owner; reaping descendants is not attempted.
- Verified only as an ordinary user and on Linux: the uid switch itself has a root-only test
  (`sudo bun test tests/file-worker.test.ts`), and the macOS path is untested.

## Running the tests as root

`sudo bun test tests/file-worker.test.ts tests/env-files.test.ts` runs the ownership-switch
tests (a worker as `nobody`, which the owner rule refuses root's `.env` in its folder). A
fixture folder there is root's own, and root's own folders are worked in by the server, never by a worker, so the tests that stand in for or watch a worker
(the `envWorker.run` stand-ins, the concurrency and post-commit ones, the spawn failure) are
skipped under root rather than hanging; the same behaviours are covered by the unprivileged
run, which is the one to trust for them.
