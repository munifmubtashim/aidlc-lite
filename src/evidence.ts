import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import { Gate } from './state.js';
import { NativeFsBoundary as native, type NativeHandle } from './native-fs.js';
import { syncDirectory, syncFile } from './locking.js';

export const REQUIRED_EVIDENCE: Readonly<Record<Gate, readonly string[]>> = {
  inception: [
    'requirements.md',
    'acceptance-criteria.md',
    'design.md',
    'tasks.md',
  ],
  construction: [
    'candidate.tar',
    'implementation-log.md',
    'review-report.md',
    'review-report.json',
    'change-summary.md',
  ],
  release: ['check-evidence.json', 'image-digest.txt'],
};

const DIRECTORY_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY;

// Ledger-relative paths use "/"; on Windows path.join produces "\\" too.
const SEPARATOR = process.platform === 'win32' ? /[\\/]/u : '/';

function components(relativePath: string): string[] {
  if (
    relativePath.startsWith('/') ||
    (process.platform === 'win32' && /^(?:[\\]|[A-Za-z]:)/u.test(relativePath))
  ) {
    throw new Error('Evidence path must be relative to the ledger directory');
  }
  const parts = relativePath.split(SEPARATOR);
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('Invalid relative evidence path');
  }
  return parts;
}

function close(handle: NativeHandle | null): void {
  if (handle) native.close(handle);
}

/** Open each directory component relative to the retained ledger root. */
function openDirectory(root: NativeHandle, relativePath: string): NativeHandle {
  const parts = components(relativePath);
  let current = root;
  let owned: NativeHandle | null = null;
  try {
    for (const part of parts) {
      const next = native.openChild(current, part, DIRECTORY_FLAGS);
      const previous = owned;
      current = next;
      owned = next;
      close(previous);
    }
    if (!owned) throw new Error('Expected a directory path');
    const result = owned;
    owned = null;
    return result;
  } finally {
    close(owned);
  }
}

function openParent(
  root: NativeHandle,
  relativePath: string,
): {
  parent: NativeHandle;
  name: string;
} {
  const parts = components(relativePath);
  const name = parts.pop();
  if (!name) throw new Error('Expected a file path');
  return {
    parent: parts.length === 0 ? root : openDirectory(root, parts.join('/')),
    name,
  };
}

function updateFileDigest(
  parent: NativeHandle,
  name: string,
  displayPath: string,
): Buffer {
  const file = native.openChild(parent, name, fsConstants.O_RDONLY);
  try {
    const info = native.stat(file);
    if (!info.file)
      throw new Error(`Missing regular gate evidence file: ${displayPath}`);
    const hash = createHash('sha256');
    for (;;) {
      const chunk = native.readBytes(file, 64 * 1024);
      if (chunk === null) break;
      hash.update(chunk);
    }
    return hash.digest();
  } finally {
    native.close(file);
  }
}

/** Hash exact names and bytes in the same ordered format as Milestone 1. */
export async function snapshot(
  root: NativeHandle,
  relativePath: string,
  gate: Gate,
  displayRoot = relativePath,
): Promise<string> {
  const directory = openDirectory(root, relativePath);
  const digest = createHash('sha256');
  try {
    for (const name of REQUIRED_EVIDENCE[gate]) {
      const fileDigest = updateFileDigest(
        directory,
        name,
        join(displayRoot, name),
      );
      digest.update(name, 'utf8');
      digest.update('\0', 'utf8');
      digest.update(fileDigest);
    }
    return digest.digest('hex');
  } finally {
    native.close(directory);
  }
}

export function exists(root: NativeHandle, relativePath: string): boolean {
  if (isTemporaryArchivePath(relativePath)) return false;
  let parent: NativeHandle;
  let name: string;
  try {
    ({ parent, name } = openParent(root, relativePath));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('No such file or directory')
    ) {
      return false;
    }
    throw error;
  }
  try {
    return native.statChild(parent, name) !== null;
  } finally {
    if (parent !== root) native.close(parent);
  }
}

function ensureDirectory(parent: NativeHandle, name: string): NativeHandle {
  const entry = native.statChild(parent, name);
  if (entry) {
    if (!entry.directory)
      throw new Error(`Evidence archive must be a regular directory: ${name}`);
    return native.openChild(parent, name, DIRECTORY_FLAGS);
  }
  try {
    native.mkdirChild(parent, name);
  } catch (error) {
    // Another cooperative operation may have created it after statChild.
    if (!(error instanceof Error && error.message.includes('File exists')))
      throw error;
    const raced = native.statChild(parent, name);
    if (!raced?.directory) throw error;
  }
  return native.openChild(parent, name, DIRECTORY_FLAGS);
}

async function copyEvidenceFile(
  sourceDirectory: NativeHandle,
  destinationDirectory: NativeHandle,
  name: string,
  displayPath: string,
): Promise<void> {
  const source = native.openChild(sourceDirectory, name, fsConstants.O_RDONLY);
  let destination: NativeHandle | null = null;
  try {
    if (!native.stat(source).file) {
      throw new Error(
        `Missing regular gate evidence file: ${join(displayPath, name)}`,
      );
    }
    destination = native.openChild(
      destinationDirectory,
      name,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    );
    for (;;) {
      const chunk = native.readBytes(source, 64 * 1024);
      if (chunk === null) break;
      native.writeBytes(destination, chunk);
    }
    await syncFile(destination);
  } finally {
    try {
      if (destination) native.close(destination);
    } finally {
      native.close(source);
    }
  }
}

/** Move a damaged archive bundle and sync its retained parent directory. */
export async function quarantineBundle(
  root: NativeHandle,
  archivePath: string,
  digest: string,
  displayRoot: string,
): Promise<string> {
  const archive = openDirectory(root, archivePath);
  const destinationName = `quarantine-${digest}-${randomUUID().replaceAll('-', '')}`;
  const source = join(displayRoot, archivePath, digest);
  const destination = join(displayRoot, archivePath, destinationName);
  try {
    native.renameNoReplace(archive, digest, archive, destinationName);
    try {
      await syncDirectory(archive, join(displayRoot, archivePath));
      await syncDirectory(root, displayRoot);
    } catch (error) {
      throw new Error(
        `Quarantine sync failed after moving ${source} to ${destination}. Check both paths before retrying.`,
        { cause: error },
      );
    }
    return join(archivePath, destinationName);
  } finally {
    native.close(archive);
  }
}

/** Preserve a verified, immutable copy before the submission event is appended. */
export async function preserve(
  root: NativeHandle,
  sourcePath: string,
  archivePath: string,
  gate: Gate,
  digest: string,
  displayRoot: string,
): Promise<void> {
  const source = openDirectory(root, sourcePath);
  let archive: NativeHandle | null = null;
  const temporaryName = `.capture-${randomUUID().replaceAll('-', '')}`;
  let temporary: NativeHandle | null = null;
  let temporaryCreated = false;
  let published = false;
  let failure: unknown;
  try {
    archive = ensureDirectory(root, archivePath);
    const existing = native.statChild(archive, digest);
    if (!existing) {
      native.mkdirChild(archive, temporaryName);
      temporaryCreated = true;
      await syncDirectory(archive, join(displayRoot, archivePath));
      temporary = native.openChild(archive, temporaryName, DIRECTORY_FLAGS);
      for (const name of REQUIRED_EVIDENCE[gate]) {
        await copyEvidenceFile(
          source,
          temporary,
          name,
          join(displayRoot, sourcePath),
        );
      }
      if (
        (await snapshot(
          root,
          temporaryPath(archivePath, temporaryName),
          gate,
          displayRoot,
        )) !== digest ||
        (await snapshot(root, sourcePath, gate, displayRoot)) !== digest
      ) {
        throw new Error('Gate evidence changed during capture');
      }
      await syncDirectory(
        temporary,
        join(displayRoot, archivePath, temporaryName),
      );
      native.close(temporary);
      temporary = null;
      // Do not replace a concurrent publisher. A collision leaves this
      // uniquely named incomplete artifact for explicit operator recovery.
      native.renameNoReplace(archive, temporaryName, archive, digest);
      published = true;
    } else if (!existing.directory) {
      throw new Error(
        `Evidence archive destination is not a directory: ${digest}`,
      );
    }

    if (
      (await snapshot(root, join(archivePath, digest), gate, displayRoot)) !==
      digest
    ) {
      throw new Error('Archived evidence does not match its digest');
    }
    // Preserve the established durability contract for both newly published
    // and already present verified archives.
    await syncDirectory(archive!, join(displayRoot, archivePath));
    await syncDirectory(root, displayRoot);
  } catch (error) {
    failure = error;
  }

  const closeErrors: unknown[] = [];
  if (temporaryCreated && !published) {
    if (temporary) {
      try {
        await syncDirectory(
          temporary,
          join(displayRoot, archivePath, temporaryName),
        );
      } catch (error) {
        closeErrors.push(error);
      }
    }
    if (archive) {
      try {
        await syncDirectory(archive, join(displayRoot, archivePath));
      } catch (error) {
        closeErrors.push(error);
      }
    }
  }
  for (const handle of [temporary, archive, source]) {
    if (!handle) continue;
    try {
      native.close(handle);
    } catch (error) {
      closeErrors.push(error);
    }
  }
  if (closeErrors.length > 0) {
    failure =
      failure === undefined
        ? closeErrors[0]
        : new AggregateError(
            [failure, ...closeErrors],
            'Evidence operation and descriptor cleanup failed',
          );
  }
  if (failure !== undefined) {
    if (temporaryCreated && !published) {
      throw new Error(
        `Evidence capture failed; incomplete temporary archive retained at ${join(displayRoot, archivePath, temporaryName)}. Inspect manually before recovery.`,
        { cause: failure },
      );
    }
    throw failure;
  }
}

function temporaryPath(archivePath: string, temporaryName: string): string {
  return `${archivePath}/${temporaryName}`;
}

function isTemporaryArchivePath(relativePath: string): boolean {
  return relativePath
    .split(SEPARATOR)
    .some((part) => part.startsWith('.capture-'));
}

export async function matchesBundle(
  root: NativeHandle,
  relativePath: string,
  gate: Gate,
  digest: string,
  displayRoot = relativePath,
): Promise<boolean> {
  if (isTemporaryArchivePath(relativePath)) return false;
  try {
    return (await snapshot(root, relativePath, gate, displayRoot)) === digest;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}
