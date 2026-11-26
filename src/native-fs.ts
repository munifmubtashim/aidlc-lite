import { createRequire } from 'node:module';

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
const require = createRequire(import.meta.url);
const native = require('../build/Release/ledger_fs.node') as NativeFs;
export const NativeFsBoundary = native;
