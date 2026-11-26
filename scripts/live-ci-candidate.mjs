import { constants as fsConstants } from 'node:fs';
import { NativeFsBoundary as native } from '../dist/native-fs.js';
import { MAX_CANDIDATE_FILE_BYTES } from '../dist/experiment/candidate.js';

const sensitiveName =
  /(^\.env(?:\.|$)|^\.npmrc$|^\.netrc$|^\.pypirc$|^\.git-credentials$|^\.dockerconfigjson$|^\.gitleaks(?:\.toml|ignore)$|\.(?:pem|p12|pfx|key)$|(?:secret|credential|private[-_]?key))/iu;

/** Read a regular repository file through retained, no-follow descriptors. */
export function readRepositoryFile(
  rootHandle,
  relativePath,
  maxBytes = MAX_CANDIDATE_FILE_BYTES,
) {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    maxBytes > MAX_CANDIDATE_FILE_BYTES
  ) {
    throw new Error('Acceptance input byte limit is invalid');
  }
  const parts = relativePath.split('/');
  if (
    relativePath.includes('\\') ||
    relativePath.startsWith('/') ||
    parts.some((part) => ['', '.', '..'].includes(part)) ||
    parts.some((part) =>
      /hidden[-_]?evaluation|final[-_]?evaluation/iu.test(part),
    ) ||
    parts.some((part) => ['.aws', '.ssh', '.gnupg'].includes(part)) ||
    parts.some((part) => sensitiveName.test(part))
  ) {
    throw new Error(
      `Refusing a private or unsafe acceptance input: ${relativePath}`,
    );
  }

  let parent = rootHandle;
  let ownsParent = false;
  let file;
  try {
    for (const part of parts.slice(0, -1)) {
      const child = native.openChild(
        parent,
        part,
        fsConstants.O_RDONLY | fsConstants.O_DIRECTORY,
      );
      const childStat = native.stat(child);
      if (
        !childStat.directory ||
        childStat.uid !== process.getuid?.() ||
        (childStat.mode & 0o022) !== 0
      ) {
        native.close(child);
        throw new Error(
          `Acceptance directory is shared-writable or not researcher-owned: ${relativePath}`,
        );
      }
      if (ownsParent) native.close(parent);
      parent = child;
      ownsParent = true;
    }
    file = native.openChild(parent, parts.at(-1), fsConstants.O_RDONLY);
    const fileStat = native.stat(file);
    if (
      !fileStat.file ||
      fileStat.uid !== process.getuid?.() ||
      (fileStat.mode & 0o022) !== 0
    ) {
      throw new Error(
        `Acceptance input is not a researcher-owned, non-shared-writable regular file: ${relativePath}`,
      );
    }
    const chunks = [];
    let totalBytes = 0;
    for (;;) {
      const readLimit = Math.min(64 * 1024, maxBytes - totalBytes + 1);
      const chunk = native.readBytes(file, readLimit);
      if (chunk === null) break;
      if (totalBytes + chunk.length > maxBytes) {
        throw new Error(`Acceptance input exceeds size limit: ${relativePath}`);
      }
      totalBytes += chunk.length;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    if (file) native.close(file);
    if (ownsParent) native.close(parent);
  }
}
