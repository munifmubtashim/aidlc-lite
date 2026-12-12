import { constants as fsConstants } from 'node:fs';
import {
  NativeFsBoundary as native,
  researcherUid,
  type NativeHandle,
} from './native-fs.js';
import type { FileHandle } from 'node:fs/promises';

const LOCK_RETRY_MS = 10;

/**
 * flockSync with LOCK_NB returns immediately on contention. Retrying on a timer
 * keeps lock waiters from occupying libuv workers needed by the active writer.
 */
async function acquireExclusive(handle: NativeHandle): Promise<void> {
  while (true) {
    try {
      if (native.tryLock(handle, true)) return;
      await new Promise<void>((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    } catch (error) {
      throw error;
    }
  }
}

/** Sync a directory after adding, renaming, or removing a durable entry. */
export async function syncDirectory(
  pathOrHandle: string | NativeHandle | FileHandle,
  diagnosticPath?: string,
): Promise<void> {
  void diagnosticPath;
  if (typeof pathOrHandle === 'string')
    throw new Error('Path-based directory sync is disabled');
  if ('sync' in pathOrHandle && 'fd' in pathOrHandle) await pathOrHandle.sync();
  else native.sync(pathOrHandle);
}

export async function syncFile(
  handle: NativeHandle | FileHandle,
): Promise<void> {
  if ('sync' in handle && 'fd' in handle) await handle.sync();
  else native.sync(handle);
}

/** Hold a kernel advisory lock for one ledger transaction. */
export class LedgerLock {
  private constructor(private readonly handle: NativeHandle) {}

  get fileHandle(): NativeHandle {
    return this.handle;
  }

  static async acquire(root: NativeHandle): Promise<LedgerLock> {
    const flags =
      fsConstants.O_RDWR |
      fsConstants.O_CREAT |
      fsConstants.O_APPEND |
      fsConstants.O_NOFOLLOW;
    const handle = native.openChild(root, 'events.jsonl', flags);

    try {
      const info = native.stat(handle);
      const uid = researcherUid();
      if (
        !info.file ||
        uid === undefined ||
        info.uid !== uid ||
        info.mode & 0o077
      ) {
        throw new Error('Ledger file must be private and researcher-owned');
      }
      await acquireExclusive(handle);
      return new LedgerLock(handle);
    } catch (error) {
      native.close(handle);
      throw error;
    }
  }

  async release(): Promise<void> {
    try {
      native.unlock(this.handle);
    } finally {
      native.close(this.handle);
    }
  }
}
