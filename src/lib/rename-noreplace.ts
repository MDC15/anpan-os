/**
 * rename() that never replaces what is at the destination: Linux's renameat2 with
 * RENAME_NOREPLACE, reached through bun:ffi since neither Node's fs nor Bun exposes it.
 *
 * Plain rename() replaces a file at the destination, and an empty folder too, so publishing
 * a result under a name checked a moment earlier can still overwrite something put there in
 * between. With RENAME_NOREPLACE the kernel makes the check and the rename one step.
 *
 * Elsewhere (macOS, a libc that cannot be loaded) and on filesystems that do not implement
 * the flag (some FUSE and network mounts answer EINVAL), the answer is "unsupported", and
 * the caller falls back to something weaker that it documents.
 */
import { dlopen, FFIType, ptr, read } from "bun:ffi";

export type RenameNoReplaceResult = "renamed" | "exists" | "unsupported";

const AT_FDCWD = -100;
const RENAME_NOREPLACE = 1;
const EEXIST = 17;
const ENOTEMPTY = 39;
/** errno values meaning "this filesystem or kernel cannot do it", not "it failed". */
const UNSUPPORTED = new Set([22 /* EINVAL */, 38 /* ENOSYS */, 95 /* EOPNOTSUPP */]);

interface Libc {
  renameat2: (olddirfd: number, oldpath: ReturnType<typeof ptr>, newdirfd: number, newpath: ReturnType<typeof ptr>, flags: number) => number;
  errno: () => number;
}

let libc: Libc | null | undefined;

/** libc's renameat2 and errno, loaded once; null where they cannot be. */
function loadLibc(): Libc | null {
  if (libc !== undefined) return libc;
  libc = null;
  if (process.platform !== "linux") return libc;
  for (const name of ["libc.so.6", "libc.so"]) {
    try {
      const { symbols } = dlopen(name, {
        renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
        __errno_location: { args: [], returns: FFIType.ptr },
      });
      libc = {
        renameat2: (a, b, c, d, e) => symbols.renameat2(a, b, c, d, e),
        errno: () => {
          const at = symbols.__errno_location();
          return at ? read.i32(at, 0) : 0;
        },
      };
      return libc;
    } catch {
      // Not this name; try the next, or give up and report "unsupported".
    }
  }
  return libc;
}

/** A NUL-terminated copy of `path`, kept alive by the caller for the length of the call. */
function cPath(path: string): Buffer {
  return Buffer.from(`${path}\0`);
}

/**
 * Rename `from` to `to` unless something exists at `to`. "exists" leaves both untouched;
 * "unsupported" means nothing was tried that changed anything. Other failures throw, with
 * the errno number.
 */
export function renameNoReplace(from: string, to: string): RenameNoReplaceResult {
  const c = loadLibc();
  if (!c) return "unsupported";
  const a = cPath(from);
  const b = cPath(to);
  if (c.renameat2(AT_FDCWD, ptr(a), AT_FDCWD, ptr(b), RENAME_NOREPLACE) === 0) return "renamed";
  const errno = c.errno();
  if (errno === EEXIST || errno === ENOTEMPTY) return "exists";
  if (UNSUPPORTED.has(errno)) return "unsupported";
  throw Object.assign(new Error(`rename of ${from} to ${to} failed (errno ${errno})`), { errno });
}
