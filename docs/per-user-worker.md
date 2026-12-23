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
exactly one final `result` (`{path, recovery?, content?}`) or `error`
(`{kind: job|env|refused|other, message, status?}`). Errors come back as the same class the
in-process code throws (`JobError`, `EnvFileError` with its 404/422), so routes and the job
system are unchanged; `refused` is a worker that did nothing at all (it was not given a
request it understands, or is not who it was meant to be) and is raised as a
`WorkerRefusalError`. Requests: `extract`, `compress`, `write-env`, `recover-env` (with
`discard` and `force`, and with `force` the SHA-256 `next` of what the failed write was
writing; its `result` says what it found and did, `recovery`), and `read-env` (a bounded read
as the owner; the text comes back as `content`; the server measures it in UTF-8 bytes against
what it asked for). An env request's folder must be an absolute path (the server resolves it
once per sequence; a worker starts in `/`, where a relative one names another place), or the
request is refused. A request carries at most an env file's new content; old content never
crosses the protocol, and nothing the owner could not read is read by the server and sent to
them. Archive limits are validated as finite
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
- Env files no longer write a temp file and rename it over the target, which needed owner
  and mode carried over by hand and lost ACLs and xattrs. An existing file is written **in
  place** through an `O_RDWR|O_NOFOLLOW|O_NONBLOCK|O_NOCTTY` handle on a regular file with
  `nlink == 1` (a second hard link is refused), so owner, mode, ACLs and xattrs stay. The new
  content is written over the old, cut to length and fsynced; if that fails midway the old
  content is written back. The cost: an outside reader could see a half-written file for a
  moment (the job system keeps anpan-os's own Compose runs off a stack while its files are
  written). The "owner cannot be kept, refuse" path is gone with the rename.
- **A sidecar beside the file, made by the writer.** A write in place that is stopped part
  way (a worker killed at its 30 s limit, the machine gone) cannot undo itself. So before it
  touches the file, the writer (the worker as the owner, or the server for a root folder,
  through the held folder) saves what the file held **and what it is about to hold** in a
  hidden sidecar in the same folder, `.<name>.anpan-backup` (not ending in `.env`, so never
  listed or edited as an env file). Format v2, self-describing:

  ```
  anpan-env-backup/2 present <oldLen> <newLen> <dev>:<ino>\n<old bytes><new bytes>
  anpan-env-backup/2 absent 0 <newLen> <dev>:<ino>\n<new bytes>     (a file being created)
  ```

  The first byte of the kind word is the sidecar's state, changed in place one byte at a time
  (each a single write that is done or not, fsynced): lowercase (`present`, `absent`) is a
  write whose outcome is judged by the file; capitalised (`Present`, `Absent`) is a restoration
  under way (below); `-` (`-resent`, `-bsent`) is **done with**: its save was acknowledged, or
  its restoration finished. A done sidecar is never put back and never judged by the file:
  every reader, forced or not, only removes it. Builds that do not know `-` read the word as no
  kind, a sidecar that is not a whole one, and also only remove it.

  Created `O_CREAT|O_EXCL|O_NOFOLLOW`, 0600, the writer's own, fsynced along with its folder
  entry. The two lengths tell a whole sidecar from one cut short while it was made, which is
  dropped: the file was not touched yet. `<dev>:<ino>` (20 zero-padded digits each) is the
  **identity of the file the write changed**, taken from the handle that is written through.
  For a file being created it is zeros when the sidecar is made (the sidecar comes first, so
  the file can be removed again) and is filled in, in place and synced, once the file exists;
  zeros, or a sidecar without the field (the first builds of this version), mean "not known"
  and the file is then judged by its content alone. Both contents are held by the writer anyway (the new
  one is the request, at most the protocol's line limit). **The writer never removes the
  sidecar and never tries to undo its own failed write** (its failed undo would leave the file
  in a state nothing could tell from a hand edit): it leaves file and sidecar as they are and
  reports the failure to whoever asked.
- **Recovery** (`recover-env`, or in-process `recoverEnvFile`) works on the sidecar, under the
  same safe opens (`nlink == 1`, `O_NOFOLLOW`). It refuses, reading nothing, a sidecar that is
  a link, not a regular file, has another hard link, or is not owned by the writer's own uid.
  Every byte is read and written by the owner's own process, so it discloses nothing the owner
  could not already read, and since no content crosses the protocol, no size limit applies.
  There are two kinds:
  - **Settling** (not forced; used before any write to the file and by settle-before-use) goes
    by what the file holds now, a pure function `classifyEnvBackup(file, old, next)`:
    - the file equals `next`: the save had finished. Only the sidecar is removed; the file is
      never restored. So a successful save or redeploy whose cleanup failed is harmless.
    - else, with *p* the length of the common prefix of the file and `next`, if
      `file[p:] == old[p:]`: exactly what an in-place write that stopped leaves (the start of
      `next` over the rest of `old`; this includes "not begun" and "written, not yet cut to
      length"). The old bytes are put back in place and the sidecar removed.
    - otherwise someone changed the file since (a hand edit): the file is left alone, a warning
      is logged, and the stale sidecar is removed. A link or a non-regular file at the name, or
      one larger than either content, counts as changed.
    - for `absent`: the file equals `next` (finished: sidecar removed), or is empty or a prefix
      of `next` (interrupted: the file the save created is removed, then the sidecar), or
      anything else (left alone, sidecar removed).
  - **Forced** (`force: true`) restores the old bytes whatever the file holds now, or removes a
    created file, then removes the sidecar. Used by (a) the failure path of a save (the write,
    the read-back, the comparison, or marking its sidecar done failed) and (b) a deploy's
    rollback. `discard: true` removes the sidecar without touching the file.
  - **A save's forced recovery is bound to that save.** The failure path of a save sends the
    SHA-256 of the content it was writing (`next`). A sidecar whose recorded new bytes have
    another digest was not made by this save: it is one an earlier save left, which this save's
    worker died before settling (it settles first, and writes nothing before its own sidecar
    exists). It is settled by the file's state instead of put back, so a failed save never
    reverts one that came before it. A deploy's rollback sends no digest: the deploy settled
    every file it writes before it started, so the sidecars it finds are its own.
  - **Only the file the save changed is put back.** A recovery never writes old bytes into (or
    removes) a file whose identity differs from the one recorded: another file that took the
    name since (an editor's rename over it, a file made by someone else in a folder they can
    write) is not the save's to undo, and in a root-owned folder its bytes would otherwise go
    into a file another user may read. The check is made on the handle that is written
    through, so a swap after a look cannot get past it. A settle (and a marked restoration
    resumed) treats it as `changed`: the file is left, a warning is logged, the sidecar goes.
    A forced recovery refuses with an error and keeps the sidecar. The same holds for anything
    at the name that is not a regular file (a link, a FIFO): no write of ours leaves one, so it
    is never written into and never removed, forced or not. A name that holds no file now is
    still given the old bytes (nothing is overwritten): the sidecar's identity is first set to
    "not known" (synced), and once the file is made again, to the new file's (synced), so a
    restoration stopped while it fills the new file is finished next time, not taken for
    another's file.
  - **Either way, putting the old bytes back is noted first, and the note is required.** Before
    a restoration touches the file, the first letter of the sidecar's kind word is capitalised
    in place (`present` → `Present`, `absent` → `Absent`: one byte, so one write that is done
    or not, never a half-written word; fsynced) and from then on the sidecar is finished by
    putting the old bytes back, whatever the file holds. A restoration killed part way leaves a
    mixture no ordinary write explains; without the note a later settle would read it as a hand
    edit, keep it and drop the only copy of the old bytes. So a sidecar that cannot be written
    (read-only to its owner) **refuses the restoration**, with the file and the sidecar left as
    they are and an error saying to make it writable or remove it. Where nothing is to be put
    back (the file already holds the old bytes, or the save finished, or `discard`), such a
    sidecar is still read and removed. A restoration that is resumed (the sidecar already
    capitalised) writes the letter again and syncs before it touches the file: the earlier note
    may never have reached the disk (its sync failed), and a later sync need not write what a
    failed one did not; and a read-only sidecar refuses there too.
  - **Every sidecar is marked done before it goes.** Whatever a recovery found and did (put
    back, finished, changed, discarded), the kind's first letter becomes `-` (one byte, synced)
    and only then is the sidecar removed. If the removal fails, the sidecar is inert: the
    failure is logged, not raised, and the next look removes it (a save in between finds it in
    the way of its own sidecar and is refused, naming it). Only a sidecar that could be neither
    marked nor removed, and so might still act, is an error, naming it to remove by hand.
  - **First-version sidecars** (`anpan-env-backup/1 present <len>` and the old bytes, or
    `absent 0`; only ever on unreleased builds of this branch) hold no "to be written" content,
    so they are never judged by the file: their old bytes are put back, then the sidecar goes.
  The file is read for settling by a bounded read (see below).
- **When it runs, and the backup's lifetime.** Changes to one env file are serialised in the
  server by a lock keyed by the held folder (dev:ino) and the name, taken *once* around a
  whole sequence (KeyedLock is not reentrant): the write, its check, the discard and any
  recovery happen in one hold, so a failed save can only ever put back what was there when
  *it* started, never undo a save that came between. Every write first settles a sidecar left
  by a write that was never acknowledged. A plain save keeps its sidecar **through the worker's
  completion and the parent's read-back**; only after the read-back verifies is it discarded
  (same hold of the lock): marked done, then removed. **A save is acknowledged only once its
  sidecar is marked done or removed.** An unmarked leftover would still describe the save, and
  later could put its old bytes back (a forced recovery of another save) or take a later edit
  that happens to look like a stopped write for one (a settle). So if the discard fails, the
  save fails, and is forced back like any other failure; if that forced recovery then finds the
  sidecar gone or done (the discard's worker did its work and died before answering), there is
  nothing to put back, the file holds what was verified, and the save stands. A
  save that fails for any reason but a refusal (`EnvFileError`, decided before a byte is
  written) or an unavailable worker (below) is **forced** back; if that fails too, the error
  says the file may be partly written and is put back before the next change to it. A
  redeploy's writes keep their sidecars until its checks pass, then drop them (`discard`); its
  rollback force-recovers each file it wrote (removing those it created). Files a deploy leaves
  unchanged never enter `wrote`, so a rollback leaves them alone; neither do those whose write
  was refused, whose worker did nothing, or that failed and were put back from their sidecar
  already. The server reads nothing for a rollback: the deploy's old root-read env snapshot is
  gone.
- **A rollback that cannot roll back says so.** The folder's owner can remove a sidecar, and
  the old content is kept nowhere else. A forced recovery reports what it found (`recovery`
  in the worker's result, or from the in-process call): `none` (no sidecar) or no answer at all
  fails the rollback for that file (`rollbackEnvFileAsOwner` throws), and Compose logs "Could
  not put back every file as it was; check these by hand" and the reason, never "Restored".
- **A refusal that started no write changes nothing.** A failed save is forced back, except
  when the failure is one that ran no write: an `EnvFileError`, a worker that never started
  (`WorkerUnavailableError`) and a worker that did nothing (`WorkerRefusalError`). Putting back
  after those could revert an earlier save whose sidecar was kept for a deploy.
- **Settle before use.** `settleEnvFiles(dir, only?)` finds the sidecars in a stack folder (by
  their names, so a created file that is gone is found too) and settles each under its own
  lock, by the folder's owner. A job passes `only`: the files its stack uses (`.env`, the names
  its compose file gives under `env_file:`, and for a redeploy also those its new compose file
  names and those it sends), so a sidecar beside a name the stack never reads, which anyone who
  may add names to the folder could make unsettleable, cannot stop a start, an update or a
  redeploy. An `env_file:` path is taken as Compose takes it: relative to the stack folder and
  normalised (`././app.env`, `sub/../app.env` and the absolute path all name `app.env`), and
  kept when it lands directly in the folder with an env file's name; the editor's stricter
  list of plain names is not used for this. The read routes settle every name they show. It runs at the start of every operation that reads env files: a start
  (`runStart`), an update (`runUpdate`, hence update-all), and a redeploy, where it is done
  *before* `previous` is read, so the deploy's rollback and its "unchanged, skip the write"
  decision see the real files and no stale sidecar survives a deploy for a file it leaves
  alone. It also runs before the env file list and read routes answer, so the editor never
  shows a half-written file; there only when no job holds the stack (a deploy keeps sidecars
  of writes under way, which are not for the editor to judge), and a failure is logged and the
  file shown as it is. A job that cannot settle (a sidecar anpan-os did not make, say) fails
  before any command runs: a file that cannot be put right is not one to start containers
  from. `restart` does not read env files again (Compose reuses the containers' environment),
  so it does not settle.
- **A spawn that throws** (out of file descriptors, say) before any process exists is a
  `WorkerUnavailableError`, like a missing `setpriv`: nothing was asked of the file, so no
  recovery is tried. A worker that started and then failed is not: it may have changed the file.
- **The write is checked.** After a worker answers "done", the server reads the file back
  itself (`readEnvFileBytes`, the GET route's safe opens) and compares it byte for byte with
  what it asked for; a mismatch is a failed write (forced back). The read-back reads at most
  the expected length plus one byte in a bounded loop (never `stat` then `readFile`, which a
  file grown in between would defeat): more than that is an error and nothing larger is
  loaded. This establishes that the bytes were there when read, not that they stay: the
  folder's owner can change their own file at any time after.
- **Removal is checked.** `removeIfOurs` (the dev/inode check before removing a name)
  treats only "not there" as absent; any other stat or removal error is thrown. A recovery
  that then finds the sidecar still there logs it when it is marked done (inert), and raises
  it when it is not.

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
- A redeploy sent without `env` now reads the base `.env` as the folder's owner (`read-env`,
  no link followed, at most 1 MiB), and derives the platform defaults from that. A `.env` the
  owner cannot read, or a link, is left as it is (logged) unless the redeploy sends one. Its
  `PUID`/`PGID` are then not known, so **missing bind folders under the data root are not
  created** (each is named in the log; Compose makes them as root, as it would without
  anpan-os), unless anpan-os's own environment sets both `PUID` and `PGID`, which Compose
  takes over `.env` anyway. Guessing `[apps]` from config.toml could give a new data folder to
  the wrong account. A redeploy that **sends** `env` reads nothing first and always writes it,
  checked by the server's own read-back: "the file already holds this" is the owner's worker's
  word, and is not taken for a write. The extra env files a redeploy sends are still compared
  with root's read of the existing ones (a comparison only; nothing read is sent anywhere).
- On a redeploy sent without `env`, the owner of new bind folders comes from the worker's read
  of `.env` (when no platform default has to be added, nothing is written or read back). A
  folder owner who tampers with their worker could so choose that owner without changing the
  file Compose reads. Not changed: the owner owns the folder and can put those `PUID`/`PGID`
  in `.env` itself, which is where the merge base took them from too; root only creates
  missing sources under the app data root, never anything that exists or lies elsewhere.
- A recovery that removes a file a save created (forced, or a settle that found the creation
  stopped part way) checks on a handle that the name is that file, then removes it by name.
  Someone else who may write in the folder could swap another entry in between, and lose it.
  Linux and macOS have no unlink by handle; the swap needs write access to the owner's folder
  (the group case above); and the merge base already removed created files by name in a
  rollback. Left as it is.
- A deploy's sidecars are discarded (marked done, then removed) only once it has passed its
  checks, and a failure there is logged, not raised: the deploy has already succeeded. One
  that could be neither marked nor removed stays as a written sidecar; a forced recovery of a
  later save that died before settling it does not revert it (it is bound to that save by its
  digest), but a settle judges it by the file, and could take an edit that looks exactly like a
  stopped write of the deploy's for one. The same digest binding cannot tell a later save of
  the very same content from the deploy's.
- A created file's identity is recorded only once it exists (by a save, or a restoration that
  makes it again); one stopped between creating it and noting that leaves "not known", and the
  file is then judged by its content.
- A stray process a worker leaves holding its output cannot hold a call any more, but it keeps
  running as the owner; reaping descendants is not attempted.
- Verified only as an ordinary user and on Linux: the uid switch itself has a root-only test
  (`sudo bun test tests/file-worker.test.ts`), and the macOS path is untested.

## Running the tests as root

`sudo bun test tests/file-worker.test.ts tests/env-files.test.ts` runs the ownership-switch
tests (a worker as `nobody`). A fixture folder there is root's own, and root's own folders are
worked in by the server, never by a worker, so the tests that stand in for or watch a worker
(the `envWorker.run` stand-ins, the concurrency and post-commit ones, the spawn failure) are
skipped under root rather than hanging; the same behaviours are covered by the unprivileged
run, which is the one to trust for them.
