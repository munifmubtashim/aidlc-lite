import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CandidateSnapshotSchema } from './ci-contract.js';
import { digestCandidateFiles } from './candidate.js';
import type { TaskStagingConfig } from './manifest.js';

export interface StagingResult {
  readonly status: 'passed' | 'failed';
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly elapsedMs: number;
  readonly candidateDigest: string;
  readonly imageTag: string;
  readonly smokeCommand: readonly string[];
  readonly smokeExitCode: number | null;
  readonly cleanupSucceeded: boolean;
  readonly message: string;
}

export interface MaterializedCandidate {
  readonly root: string;
  readonly dockerfile: string;
}

/** Permit only the provider's already-present immutable base image during staging. */
export function validateOfflineDockerfile(
  input: string,
  allowedBaseImage: string,
  allowPinnedLocalReference = false,
): void {
  if (
    !/^.+@sha256:[a-f0-9]{64}$/u.test(allowedBaseImage) &&
    !(
      allowPinnedLocalReference &&
      /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u.test(allowedBaseImage)
    )
  ) {
    throw new Error('Staging base image must be immutable and digest-pinned');
  }
  const lines = input.replace(/\\\r?\n/g, ' ').split(/\r?\n/u);
  const aliases = new Set<string>();
  let baseCount = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#\s*syntax=/iu.test(line)) {
      throw new Error(
        'Staging Dockerfile cannot select a remote build frontend',
      );
    }
    if (/^#\s*escape=/iu.test(line) && !/^#\s*escape=\\\s*$/iu.test(line)) {
      throw new Error(
        'Staging Dockerfile cannot change the parser escape character',
      );
    }
    if (line.startsWith('#')) continue;
    if (/^ADD\s+.*(?:https?:\/\/|git@|git\+|ssh:\/\/)/iu.test(line)) {
      throw new Error('Staging Dockerfile cannot fetch remote ADD sources');
    }
    if (/^RUN\s+.*--network\s*=\s*host/iu.test(line)) {
      throw new Error('Staging Dockerfile cannot request host networking');
    }
    const from =
      /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+([A-Za-z0-9_.-]+))?/iu.exec(
        line,
      );
    if (from) {
      const image = from[1]!;
      if (
        image !== allowedBaseImage &&
        image !== 'scratch' &&
        !aliases.has(image.toLowerCase())
      ) {
        throw new Error(
          'Staging Dockerfile may use only the local digest-pinned provider image',
        );
      }
      if (image === allowedBaseImage) baseCount += 1;
      if (from[2]) aliases.add(from[2].toLowerCase());
      continue;
    }
    const copyFrom = /^COPY\s+.*--from(?:=|\s+)(\S+)/iu.exec(line);
    if (
      copyFrom &&
      copyFrom[1] !== allowedBaseImage &&
      !aliases.has(copyFrom[1]!.toLowerCase())
    ) {
      throw new Error('Staging Dockerfile cannot copy from a remote image');
    }
  }
  if (baseCount === 0) {
    throw new Error('Staging Dockerfile must use the local provider image');
  }
}

export async function materializeCandidate(
  snapshotInput: unknown,
  destination: string,
  staging: TaskStagingConfig,
): Promise<MaterializedCandidate> {
  const snapshot = CandidateSnapshotSchema.parse(snapshotInput);
  if (digestCandidateFiles(snapshot.files) !== snapshot.digest) {
    throw new Error('Candidate content digest does not match its files');
  }
  if (
    staging.dockerfile.startsWith('/') ||
    staging.dockerfile.includes('\\') ||
    staging.dockerfile
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error('Invalid staging Dockerfile path');
  }
  for (const file of snapshot.files) {
    if (
      file.path.startsWith('/') ||
      file.path.includes('\\') ||
      file.path
        .split('/')
        .some((part) => part === '' || part === '.' || part === '..')
    ) {
      throw new Error('Candidate contains an invalid staging path');
    }
    const content = Buffer.from(file.contentBase64, 'base64');
    if (
      content.toString('base64') !== file.contentBase64 ||
      createHash('sha256').update(content).digest('hex') !== file.sha256
    ) {
      throw new Error(`Candidate content hash mismatch: ${file.path}`);
    }
    const path = join(destination, ...file.path.split('/'));
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, content, { mode: 0o600, flag: 'wx' });
    await chmod(path, file.mode === '100755' ? 0o700 : 0o600);
  }
  const dockerfile = join(destination, ...staging.dockerfile.split('/'));
  const info = await lstat(dockerfile);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('Staging Dockerfile must be a regular candidate file');
  }
  return Object.freeze({ root: destination, dockerfile });
}

export function newStagingImageTag(runId: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/u.test(runId) || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw new Error('Invalid staging identity');
  }
  return `aidlc-stage:${runId.slice(0, 12)}-${digest.slice(0, 20)}-${randomUUID().slice(0, 8)}`;
}
