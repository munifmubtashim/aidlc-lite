import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import {
  CandidateSnapshotSchema,
  type CandidateSnapshot,
} from './ci-contract.js';

export const MAX_CANDIDATE_BYTES = 64 * 1024 * 1024;
export const MAX_CANDIDATE_FILE_BYTES = 6 * 1024 * 1024;
const RESERVED = new Set([
  '.git',
  '.adlc',
  '.experiment-ci',
  '.experiment-ci-request.json',
  '.aidlc-ci-cache',
]);

function comparePath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function digestCandidateFiles(
  files: readonly {
    readonly path: string;
    readonly mode: string;
    readonly sha256: string;
    readonly contentBase64: string;
  }[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [...files]
          .sort((left, right) => comparePath(left.path, right.path))
          .map(({ path, mode, sha256, contentBase64 }) => ({
            path,
            mode,
            sha256,
            size: Buffer.byteLength(contentBase64, 'base64'),
          })),
      ),
    )
    .digest('hex');
}

function validateRelativePath(path: string): void {
  if (
    path.length === 0 ||
    path.length > 512 ||
    path.includes('\\') ||
    path.startsWith('/') ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error('Candidate contains an invalid relative path');
  }
}

/**
 * Capture a workspace that the provider has paused. Symlinks and special files
 * fail closed. `.git`, private ADLC state, and the CI control channel are never
 * candidate inputs. The provider must resume the worker in a finally block.
 */
export async function snapshotCandidate(
  root: string,
): Promise<CandidateSnapshot> {
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error('Candidate root must be a real directory');
  }
  const paths: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => comparePath(left.name, right.name));
    for (const entry of entries) {
      if (RESERVED.has(entry.name)) continue;
      const path = relative(root, join(directory, entry.name))
        .split(sep)
        .join('/');
      validateRelativePath(path);
      const absolute = join(directory, entry.name);
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        throw new Error(`Candidate symlinks are not allowed: ${path}`);
      }
      if (info.isDirectory()) await visit(absolute);
      else if (info.isFile()) paths.push(path);
      else throw new Error(`Candidate contains a special file: ${path}`);
      if (paths.length > 20_000)
        throw new Error('Candidate has too many files');
    }
  };
  await visit(root);
  paths.sort(comparePath);

  let totalBytes = 0;
  const files = [];
  for (const path of paths) {
    const absolute = join(root, ...path.split('/'));
    const info = await lstat(absolute);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Candidate entry changed during snapshot: ${path}`);
    }
    if (info.size > MAX_CANDIDATE_FILE_BYTES) {
      throw new Error(`Candidate file exceeds size limit: ${path}`);
    }
    const content = await readFile(absolute);
    if (content.length !== info.size) {
      throw new Error(`Candidate file changed during snapshot: ${path}`);
    }
    totalBytes += content.length;
    if (totalBytes > MAX_CANDIDATE_BYTES) {
      throw new Error('Candidate exceeds total size limit');
    }
    files.push({
      path,
      mode: info.mode & 0o111 ? ('100755' as const) : ('100644' as const),
      contentBase64: content.toString('base64'),
      sha256: createHash('sha256').update(content).digest('hex'),
    });
  }
  const digest = digestCandidateFiles(files);
  return CandidateSnapshotSchema.parse({
    version: 1,
    digest,
    totalBytes,
    files,
  });
}
