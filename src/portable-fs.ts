/**
 * Pure Node.js implementation of the native filesystem boundary.
 *
 * Used on Windows, where the POSIX addon (openat, flock, renameat2) cannot be
 * built. It can also be forced on macOS/Linux with AIDLC_FS_BACKEND=portable so
 * the same code path is exercised by the regular test suite.
 *
 * Differences from the native addon (documented in docs/developer-guide.md):
 * - Directory handles hold a path plus the directory's identity (device and
 *   inode/file ID). Every use re-checks that identity and fails closed if the
 *   directory was replaced, instead of holding an OS descriptor.
 * - Windows has no POSIX owner or mode bits. Privacy comes from the per-user
 *   ACL of the profile directory, so stat reports an owner-only mode there.
 * - Windows locks use an exclusive-share-mode sidecar file (released by the OS
 *   if the process dies). Other platforms use an O_EXCL lock file with
 *   dead-process recovery.
 * - Directory sync is a no-op on Windows (Node.js cannot open a directory
 *   there); NTFS journals metadata changes.
 */
import {
  closeSync,
  realpathSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

const WINDOWS = process.platform === 'win32';
/**
 * Placeholder owner id on Windows, which has no POSIX uid. Deliberately not
 * 0 (root on Unix). Windows privacy is enforced by assertWindowsPrivateRoot,
 * not by comparing this value.
 */
export const WINDOWS_RESEARCHER_UID = -1;

const C = fsConstants as Record<string, number | undefined>;
const O_ACCMODE = 3;
const O_CREAT = C.O_CREAT ?? 0;
const O_EXCL = C.O_EXCL ?? 0;
const O_TRUNC = C.O_TRUNC ?? 0;
const O_APPEND = C.O_APPEND ?? 0;
const O_DIRECTORY = C.O_DIRECTORY ?? 0;
const O_NOFOLLOW = C.O_NOFOLLOW ?? 0;
const O_NONBLOCK = C.O_NONBLOCK ?? 0;
// libuv's "open with share mode 0" flag. Node.js does not export it in
// fs.constants on Windows, but passes it through to libuv (uv/win.h value).
const UV_FS_O_EXLOCK = C.UV_FS_O_EXLOCK ?? 0x10000000;

const STRERROR: Record<string, string> = {
  ENOENT: 'No such file or directory',
  EEXIST: 'File exists',
  EACCES: 'Permission denied',
  EPERM: 'Operation not permitted',
  ENOTDIR: 'Not a directory',
  EISDIR: 'Is a directory',
  ENOTEMPTY: 'Directory not empty',
  EBUSY: 'Device or resource busy',
  ELOOP: 'Too many levels of symbolic links',
  EXDEV: 'Invalid cross-device link',
  EINVAL: 'Invalid argument',
  EBADF: 'Bad file descriptor',
  ENOTSUP: 'Operation not supported',
};

/** Same "<operation>: <strerror>" shape as the native addon's errors. */
const own = new WeakSet<object>();

function errnoError(operation: string, code: string, cause?: unknown): Error {
  const error = new Error(
    `${operation}: ${STRERROR[code] ?? code}`,
    cause === undefined ? undefined : { cause },
  ) as Error & { code: string };
  error.code = code;
  own.add(error);
  return error;
}

/** Convert a Node.js system error; errors raised here pass through as-is. */
function rethrow(operation: string, error: unknown): never {
  if (typeof error === 'object' && error !== null && own.has(error)) {
    throw error;
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string') throw errnoError(operation, code, error);
  throw error;
}

function coded(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  own.add(error);
  return error;
}

interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
}

class PortableHandle {
  fd: number | null;
  lockFd: number | null = null;
  lockPath: string | null = null;
  closed = false;
  constructor(
    readonly kind: 'directory' | 'file',
    readonly path: string,
    readonly readOnly: boolean,
    readonly identity: Identity,
    fd: number | null,
  ) {
    this.fd = fd;
  }
}

/** Close descriptors that callers dropped without close(), like the addon. */
const finalizer = new FinalizationRegistry<{
  fd: number | null;
  lockFd: number | null;
}>((held) => {
  for (const fd of [held.fd, held.lockFd]) {
    if (fd === null) continue;
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
  }
});
const tokens = new WeakMap<
  PortableHandle,
  { fd: number | null; lockFd: number | null }
>();

function track(handle: PortableHandle): PortableHandle {
  const token = { fd: handle.fd, lockFd: null as number | null };
  tokens.set(handle, token);
  finalizer.register(handle, token, handle);
  return handle;
}

function syncToken(handle: PortableHandle): void {
  const token = tokens.get(handle);
  if (token) {
    token.fd = handle.fd;
    token.lockFd = handle.lockFd;
  }
}

function get(value: unknown): PortableHandle {
  if (!(value instanceof PortableHandle) || value.closed) {
    throw coded('ERR_INVALID_HANDLE', 'Invalid or closed directory handle');
  }
  return value;
}

function directory(value: unknown, operation: string): PortableHandle {
  const handle = get(value);
  if (handle.kind !== 'directory') throw errnoError(operation, 'ENOTDIR');
  // Fail closed if the directory behind this handle was moved or replaced.
  let current: BigIntStats | undefined;
  try {
    current = lstatSync(handle.path, { bigint: true });
  } catch (error) {
    rethrow(operation, error);
  }
  if (
    !current.isDirectory() ||
    current.dev !== handle.identity.dev ||
    current.ino !== handle.identity.ino
  ) {
    throw coded('ERR_PATH_CHANGED', 'Directory changed after it was opened');
  }
  return handle;
}

function writable(handle: PortableHandle, message: string): void {
  if (handle.readOnly) throw coded('ERR_READ_ONLY_HANDLE', message);
}

function childName(name: unknown): string {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\0') ||
    (WINDOWS && (name.includes('\\') || name.includes(':')))
  ) {
    throw coded('ERR_INVALID_NAME', 'Expected one child name');
  }
  return name;
}

function lstatOrNull(path: string): BigIntStats | null {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false }) ?? null;
}

function currentUid(): number {
  return process.getuid?.() ?? WINDOWS_RESEARCHER_UID;
}

function describe(stats: BigIntStats): {
  file: boolean;
  directory: boolean;
  uid: number;
  mode: number;
  device: number;
  inode: number;
} {
  const file = stats.isFile();
  const isDirectory = stats.isDirectory();
  return {
    file,
    directory: isDirectory,
    // Windows has no POSIX owner or permission bits; the profile ACL is the
    // privacy boundary, so report the researcher and an owner-only mode.
    uid: WINDOWS ? WINDOWS_RESEARCHER_UID : Number(stats.uid),
    mode: WINDOWS
      ? isDirectory
        ? 0o700
        : 0o600
      : Number(stats.mode & 0o7777n),
    device: Number(stats.dev),
    inode: Number(stats.ino),
  };
}

function syncDirectoryPath(path: string): void {
  if (WINDOWS) return;
  const fd = openSync(path, fsConstants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Windows has no POSIX owner or mode bits, so the ledger's privacy cannot be
 * read from stat. Instead the ledger must live inside the researcher's own
 * %LOCALAPPDATA% folder, whose default ACL grants only that account (plus
 * SYSTEM and Administrators), is not roamed, and is not a synced folder.
 * Both paths are compared after resolving links and junctions. This does not
 * inspect ACLs, so a researcher who loosens %LOCALAPPDATA% by hand is not
 * detected (documented in docs/developer-guide.md).
 */
export function assertWindowsPrivateRoot(
  ledgerParent: string,
  localAppData: string | undefined,
  options: { caseInsensitive?: boolean } = {},
): void {
  const refuse = (detail: string): never => {
    const error = errnoError('validate root', 'EPERM');
    error.message = `validate root: ${detail}`;
    throw error;
  };
  if (!localAppData || !isAbsolute(localAppData)) {
    refuse('LOCALAPPDATA is not set; cannot confirm the ledger is private');
  }
  let base: string;
  let parent: string;
  try {
    base = realpathSync.native(localAppData!);
    parent = realpathSync.native(ledgerParent);
  } catch (error) {
    rethrow('validate root', error);
  }
  const fold = (value: string) =>
    (options.caseInsensitive ?? WINDOWS) ? value.toLowerCase() : value;
  const inside = relative(fold(base), fold(parent));
  if (
    inside.startsWith('..') ||
    isAbsolute(inside) ||
    inside.split(sep).includes('..')
  ) {
    refuse(
      `on Windows the ledger must be inside ${base} (for example ${join(base, 'aidlc-lite')})`,
    );
  }
}

function openRootImpl(
  input: unknown,
  create: unknown,
  requirePrivate: boolean,
  argumentCount: number,
): PortableHandle {
  if (create !== undefined && typeof create !== 'boolean') {
    throw coded('ERR_CREATE_MODE', 'Expected optional create boolean');
  }
  if (!requirePrivate && (argumentCount > 1 || create)) {
    throw coded(
      'ERR_READ_ONLY_ROOT',
      'Read-only source root does not support creation',
    );
  }
  if (typeof input !== 'string') {
    throw new TypeError('Expected a root path string');
  }
  const path = isAbsolute(input)
    ? resolve(input)
    : resolve(process.cwd(), input);
  const leaf = basename(path);
  if (create && (leaf === '' || leaf === '.' || leaf === '..')) {
    throw coded(
      'ERR_INVALID_NAME',
      'Ledger root must have a final directory name',
    );
  }
  if (WINDOWS && requirePrivate) {
    assertWindowsPrivateRoot(dirname(path), process.env.LOCALAPPDATA);
  }
  let info = lstatOrNull(path);
  let created = false;
  if (!info) {
    if (!create) throw errnoError('openat directory component', 'ENOENT');
    try {
      mkdirSync(path, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        rethrow('mkdirat ledger root', error);
      }
    }
    info = lstatOrNull(path);
    if (!info) throw errnoError('openat ledger root', 'ENOENT');
  }
  if (info.isSymbolicLink()) {
    throw coded(
      'ERR_FINAL_SYMLINK',
      'Final ledger component cannot be a symlink',
    );
  }
  const mode = Number(info.mode & 0o7777n);
  if (
    !info.isDirectory() ||
    (!WINDOWS &&
      (Number(info.uid) !== currentUid() ||
        (requirePrivate && (mode & 0o077) !== 0) ||
        (!requirePrivate && (mode & 0o022) !== 0)))
  ) {
    throw errnoError('validate root', 'EPERM');
  }
  if (created) {
    try {
      syncDirectoryPath(path);
      syncDirectoryPath(dirname(path));
    } catch (error) {
      rethrow('sync created ledger root and parent', error);
    }
  }
  return track(
    new PortableHandle(
      'directory',
      path,
      !requirePrivate,
      { dev: info.dev, ino: info.ino },
      null,
    ),
  );
}

function readImpl(value: unknown, size: unknown): Buffer | null {
  const handle = get(value);
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < 0 ||
    size > 1048576
  ) {
    throw new RangeError('Read size must be between 0 and 1 MiB');
  }
  if (handle.fd === null) throw errnoError('read', 'EISDIR');
  const buffer = Buffer.alloc(size);
  let count: number;
  try {
    count = readSync(handle.fd, buffer, 0, size, null);
  } catch (error) {
    rethrow('read', error);
  }
  return count === 0 ? null : buffer.subarray(0, count);
}

function writeImpl(
  value: unknown,
  data: Uint8Array,
  operation: string,
): number {
  const handle = get(value);
  writable(handle, 'Cannot write through a read-only handle');
  if (handle.fd === null) throw errnoError(operation, 'EISDIR');
  let offset = 0;
  try {
    while (offset < data.length) {
      const written = writeSync(
        handle.fd,
        data,
        offset,
        data.length - offset,
        null,
      );
      if (written <= 0) throw errnoError(operation, 'EIO');
      offset += written;
    }
  } catch (error) {
    rethrow(operation, error);
  }
  return offset;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Lock file used on non-Windows hosts when the portable backend is forced. */
function tryPidLock(lockPath: string): number | null {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(
        lockPath,
        fsConstants.O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW,
        0o600,
      );
      writeSync(fd, `${process.pid}\n`);
      fsyncSync(fd);
      return fd;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let owner = Number.NaN;
    try {
      owner = Number.parseInt(readFileSync(lockPath, 'utf8'), 10);
    } catch {
      continue; // Released between our open and read; retry.
    }
    // Only recover a lock whose writer finished and whose process has died.
    if (!Number.isInteger(owner) || owner <= 0 || pidAlive(owner)) return null;
    const stale = `${lockPath}.stale-${process.pid}-${Date.now()}`;
    try {
      renameSync(lockPath, stale);
      const recorded = Number.parseInt(readFileSync(stale, 'utf8'), 10);
      unlinkSync(stale);
      if (recorded !== owner) return null;
    } catch {
      return null;
    }
  }
  return null;
}

function tryLockImpl(value: unknown, exclusive: unknown): boolean {
  const handle = get(value);
  writable(handle, 'Cannot lock through a read-only handle');
  if (typeof exclusive !== 'boolean') {
    throw new TypeError('Expected exclusive boolean');
  }
  if (handle.lockFd !== null) return true;
  // Shared locks are taken exclusively: stricter, never weaker, than flock.
  const lockPath = join(dirname(handle.path), `.${basename(handle.path)}.lock`);
  let fd: number | null;
  try {
    if (WINDOWS) {
      try {
        // Share mode 0: Windows refuses every other open until this closes.
        fd = openSync(
          lockPath,
          fsConstants.O_RDWR | O_CREAT | UV_FS_O_EXLOCK,
          0o600,
        );
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') {
          return false;
        }
        throw error;
      }
    } else {
      fd = tryPidLock(lockPath);
    }
  } catch (error) {
    rethrow('flock', error);
  }
  if (fd === null) return false;
  handle.lockFd = fd;
  handle.lockPath = lockPath;
  syncToken(handle);
  return true;
}

function releaseLock(handle: PortableHandle): void {
  if (handle.lockFd === null) return;
  const fd = handle.lockFd;
  const lockPath = handle.lockPath;
  handle.lockFd = null;
  handle.lockPath = null;
  syncToken(handle);
  try {
    // The Windows sidecar is kept: deleting it would race with new lockers.
    if (!WINDOWS && lockPath) {
      try {
        unlinkSync(lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  } finally {
    closeSync(fd);
  }
}

function renameNoReplaceImpl(
  source: PortableHandle,
  oldName: string,
  destination: PortableHandle,
  newName: string,
): void {
  const from = join(source.path, oldName);
  const to = join(destination.path, newName);
  const info = lstatOrNull(from);
  if (!info) throw errnoError('atomic no-replace rename', 'ENOENT');
  if (!info.isDirectory()) {
    // A hard link fails atomically with EEXIST, so it never replaces.
    try {
      linkSync(from, to);
    } catch (error) {
      rethrow('atomic no-replace rename', error);
    }
    try {
      unlinkSync(from);
    } catch (error) {
      try {
        unlinkSync(to);
      } catch {
        // Leave both names; the caller reports the failure.
      }
      rethrow('atomic no-replace rename', error);
    }
    return;
  }
  // Directories: callers hold the ledger lock, so this check cannot race
  // another AI-DLC Lite writer.
  if (lstatOrNull(to)) throw errnoError('atomic no-replace rename', 'EEXIST');
  try {
    renameSync(from, to);
  } catch (error) {
    rethrow('atomic no-replace rename', error);
  }
}

export const PortableFsBoundary = {
  openRoot(path: unknown, ...rest: unknown[]): PortableHandle {
    return openRootImpl(path, rest[0], true, 1 + rest.length);
  },
  openReadRoot(path: unknown, ...rest: unknown[]): PortableHandle {
    return openRootImpl(path, rest[0], false, 1 + rest.length);
  },
  openChild(value: unknown, name: unknown, flags: unknown): PortableHandle {
    const parent = directory(value, 'openat');
    const flagBits = typeof flags === 'number' ? flags : 0;
    const accessMode = flagBits & O_ACCMODE;
    const mutating =
      accessMode !== fsConstants.O_RDONLY ||
      (flagBits & (O_CREAT | O_TRUNC | O_APPEND)) !== 0;
    if (parent.readOnly && mutating) {
      throw coded(
        'ERR_READ_ONLY_HANDLE',
        'Cannot open a writable child from a read-only root',
      );
    }
    const child = childName(name);
    const path = join(parent.path, child);
    const existing = lstatOrNull(path);
    if (existing?.isSymbolicLink()) throw errnoError('openat', 'ELOOP');
    if (existing && (flagBits & O_CREAT) !== 0 && (flagBits & O_EXCL) !== 0) {
      throw errnoError('openat', 'EEXIST');
    }
    if (existing?.isDirectory()) {
      if (mutating) throw errnoError('openat', 'EISDIR');
      return track(
        new PortableHandle(
          'directory',
          path,
          parent.readOnly,
          { dev: existing.dev, ino: existing.ino },
          null,
        ),
      );
    }
    if (O_DIRECTORY !== 0 && (flagBits & O_DIRECTORY) !== 0) {
      throw errnoError('openat', existing ? 'ENOTDIR' : 'ENOENT');
    }
    if (!existing && (flagBits & O_CREAT) === 0) {
      throw errnoError('openat', 'ENOENT');
    }
    const openFlags =
      (flagBits & ~(O_DIRECTORY | O_NONBLOCK)) | (WINDOWS ? 0 : O_NOFOLLOW);
    let fd: number;
    try {
      fd = openSync(path, openFlags, 0o600);
    } catch (error) {
      rethrow('openat', error);
    }
    try {
      const opened = fstatSync(fd, { bigint: true });
      const named = lstatOrNull(path);
      // Reject anything swapped in between the check and the open.
      // Windows can report the volume serial in two widths depending on the
      // stat API, so the file ID alone identifies the file within this folder.
      if (
        !opened.isFile() ||
        !named ||
        named.ino !== opened.ino ||
        (!WINDOWS && named.dev !== opened.dev)
      ) {
        throw coded('ERR_PATH_CHANGED', 'File changed while being opened');
      }
      return track(
        new PortableHandle(
          'file',
          path,
          parent.readOnly,
          { dev: opened.dev, ino: opened.ino },
          fd,
        ),
      );
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  },
  mkdirChild(value: unknown, name: unknown): void {
    const parent = directory(value, 'mkdirat');
    writable(parent, 'Cannot create children through a read-only handle');
    try {
      mkdirSync(join(parent.path, childName(name)), { mode: 0o700 });
    } catch (error) {
      rethrow('mkdirat', error);
    }
  },
  unlinkChild(value: unknown, name: unknown, isDirectory: unknown): void {
    const parent = directory(value, 'unlinkat');
    writable(parent, 'Cannot remove children through a read-only handle');
    if (typeof isDirectory !== 'boolean') {
      throw new TypeError('Removal mode must be a boolean');
    }
    const path = join(parent.path, childName(name));
    try {
      if (isDirectory) rmdirSync(path);
      else {
        if (lstatOrNull(path)?.isDirectory()) {
          throw errnoError('unlinkat', 'EISDIR');
        }
        unlinkSync(path);
      }
    } catch (error) {
      rethrow('unlinkat', error);
    }
  },
  renameChild(value: unknown, oldName: unknown, newName: unknown): void {
    const parent = directory(value, 'renameat');
    writable(parent, 'Cannot rename children through a read-only handle');
    try {
      renameSync(
        join(parent.path, childName(oldName)),
        join(parent.path, childName(newName)),
      );
    } catch (error) {
      rethrow('renameat', error);
    }
  },
  renameBetween(
    source: unknown,
    oldName: unknown,
    destination: unknown,
    newName: unknown,
  ): void {
    const from = directory(source, 'renameat between directories');
    const to = directory(destination, 'renameat between directories');
    if (from.readOnly || to.readOnly) {
      throw coded(
        'ERR_READ_ONLY_HANDLE',
        'Cannot rename using a read-only directory handle',
      );
    }
    try {
      renameSync(
        join(from.path, childName(oldName)),
        join(to.path, childName(newName)),
      );
    } catch (error) {
      rethrow('renameat between directories', error);
    }
  },
  renameNoReplace(
    source: unknown,
    oldName: unknown,
    destination: unknown,
    newName: unknown,
  ): void {
    const from = directory(source, 'atomic no-replace rename');
    const to = directory(destination, 'atomic no-replace rename');
    if (from.readOnly || to.readOnly) {
      throw coded(
        'ERR_READ_ONLY_HANDLE',
        'Cannot rename using a read-only directory handle',
      );
    }
    renameNoReplaceImpl(from, childName(oldName), to, childName(newName));
  },
  close(value: unknown): void {
    const handle = get(value);
    handle.closed = true;
    const fd = handle.fd;
    handle.fd = null;
    try {
      releaseLock(handle);
    } finally {
      syncToken(handle);
      finalizer.unregister(handle);
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch (error) {
          rethrow('close', error);
        }
      }
    }
  },
  sync(value: unknown): void {
    const handle = get(value);
    try {
      if (handle.fd !== null) fsyncSync(handle.fd);
      else syncDirectoryPath(directory(handle, 'fsync').path);
    } catch (error) {
      rethrow('fsync', error);
    }
  },
  read(value: unknown, size: unknown): string | null {
    return readImpl(value, size)?.toString('utf8') ?? null;
  },
  readBytes(value: unknown, size: unknown): Buffer | null {
    const chunk = readImpl(value, size);
    return chunk === null ? null : Buffer.from(chunk);
  },
  write(value: unknown, data: unknown): number {
    if (typeof data !== 'string') throw new TypeError('Expected string data');
    return writeImpl(value, Buffer.from(data, 'utf8'), 'write');
  },
  writeBytes(value: unknown, data: unknown): number {
    if (!(data instanceof Uint8Array)) {
      throw new TypeError('Expected Buffer or Uint8Array');
    }
    return writeImpl(value, data, 'write bytes');
  },
  tryLock: tryLockImpl,
  unlock(value: unknown): void {
    const handle = get(value);
    writable(handle, 'Cannot unlock through a read-only handle');
    try {
      releaseLock(handle);
    } catch (error) {
      rethrow('unlock', error);
    }
  },
  stat(value: unknown) {
    const handle = get(value);
    try {
      if (handle.fd !== null) {
        return describe(fstatSync(handle.fd, { bigint: true }));
      }
      return describe(
        statSync(directory(handle, 'fstat').path, { bigint: true }),
      );
    } catch (error) {
      rethrow('fstat', error);
    }
  },
  statChild(value: unknown, name: unknown) {
    const parent = directory(value, 'fstatat');
    const info = lstatOrNull(join(parent.path, childName(name)));
    return info ? describe(info) : null;
  },
};
