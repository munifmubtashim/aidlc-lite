import { createRequire } from 'node:module';
import { PortableFsBoundary, WINDOWS_RESEARCHER_UID } from './portable-fs.js';

export interface NativeHandle {
  readonly __nativeHandle: unique symbol;
}
interface NativeFs {
  openRoot(path: string, createIfMissing?: boolean): NativeHandle;
  openReadRoot(path: string): NativeHandle;
  openChild(handle: NativeHandle, name: string, flags: number): NativeHandle;
  mkdirChild(handle: NativeHandle, name: string): void;
  unlinkChild(handle: NativeHandle, name: string, directory: boolean): void;
  renameChild(handle: NativeHandle, oldName: string, newName: string): void;
  renameBetween(
    source: NativeHandle,
    oldName: string,
    destination: NativeHandle,
    newName: string,
  ): void;
  renameNoReplace(
    source: NativeHandle,
    oldName: string,
    destination: NativeHandle,
    newName: string,
  ): void;
  close(handle: NativeHandle): void;
  sync(handle: NativeHandle): void;
  read(handle: NativeHandle, size: number): string | null;
  readBytes(handle: NativeHandle, size: number): Buffer | null;
  write(handle: NativeHandle, data: string): number;
  writeBytes(handle: NativeHandle, data: Uint8Array): number;
  tryLock(handle: NativeHandle, exclusive: boolean): boolean;
  unlock(handle: NativeHandle): void;
  stat(handle: NativeHandle): {
    file: boolean;
    directory: boolean;
    uid: number;
    mode: number;
    device: number;
    inode: number;
  };
  statChild(
    handle: NativeHandle,
    name: string,
  ): {
    file: boolean;
    directory: boolean;
    uid: number;
    mode: number;
    device: number;
    inode: number;
  } | null;
}
/**
 * Which filesystem boundary this process uses. Windows always uses the
 * portable Node.js implementation; AIDLC_FS_BACKEND=portable forces it on
 * macOS/Linux, but only under the test suite, and AIDLC_FS_BACKEND=native
 * forbids it.
 */
export const FS_BACKEND: 'native' | 'portable' = (() => {
  const requested = process.env.AIDLC_FS_BACKEND;
  if (
    requested !== undefined &&
    requested !== 'native' &&
    requested !== 'portable'
  ) {
    throw new Error('AIDLC_FS_BACKEND must be "native" or "portable"');
  }
  if (process.platform === 'win32') {
    if (requested === 'native') {
      throw new Error(
        'The native filesystem addon is not available on Windows',
      );
    }
    return 'portable';
  }
  // On macOS/Linux the portable backend (weaker locking and path checks) is
  // only for running the test suite against the Windows code path.
  if (requested === 'portable' && process.env.VITEST === undefined) {
    throw new Error(
      'AIDLC_FS_BACKEND=portable is only allowed under the test suite on macOS/Linux; unset it to use the native addon',
    );
  }
  return requested ?? 'native';
})();

function load(): NativeFs {
  if (FS_BACKEND === 'portable')
    return PortableFsBoundary as unknown as NativeFs;
  const require = createRequire(import.meta.url);
  return require('../build/Release/ledger_fs.node') as NativeFs;
}
export const NativeFsBoundary = load();

/**
 * The researcher's OS user id, or undefined when it cannot be established.
 * Windows has no POSIX uid; the portable backend reports this fixed value for
 * files the user can open, and NTFS ACLs provide the privacy boundary.
 */
export function researcherUid(): number | undefined {
  if (process.platform === 'win32') return WINDOWS_RESEARCHER_UID;
  return process.getuid?.();
}
