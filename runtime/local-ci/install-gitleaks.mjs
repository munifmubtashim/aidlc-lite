import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const releaseBase = 'https://github.com/gitleaks/gitleaks/releases/download';
const maxDownloadBytes = 64 * 1024 * 1024;

export function assetForArch(version, arch) {
  const releaseArch = { x64: 'amd64', arm64: 'arm64' }[arch];
  if (!releaseArch)
    throw new Error(`Unsupported runtime architecture: ${arch}`);
  if (!/^\d+\.\d+\.\d+$/u.test(version)) {
    throw new Error(`Invalid Gitleaks version: ${version}`);
  }
  return `gitleaks_${version}_linux_${releaseArch}.tar.gz`;
}

export function expectedChecksum(checksumFile, asset) {
  const matches = checksumFile
    .split(/\r?\n/u)
    .map((line) => line.trim().split(/\s+/u))
    .filter(
      (fields) =>
        fields.length === 2 && fields[1].replace(/^\*/u, '') === asset,
    );
  if (matches.length !== 1 || !/^[a-f0-9]{64}$/iu.test(matches[0][0])) {
    throw new Error(`No unique official Gitleaks checksum for ${asset}`);
  }
  return matches[0][0].toLowerCase();
}

export function verifyChecksum(data, expected) {
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== expected.toLowerCase()) {
    throw new Error('Gitleaks release checksum mismatch');
  }
}

async function download(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok || !response.url.startsWith('https://')) {
    throw new Error(`Gitleaks download failed with HTTP ${response.status}`);
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxDownloadBytes) {
    throw new Error('Gitleaks download exceeds the configured size limit');
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length === 0 || data.length > maxDownloadBytes) {
    throw new Error('Gitleaks download has an invalid size');
  }
  return data;
}

export async function installGitleaks(version, options = {}) {
  const asset = assetForArch(version, options.arch ?? process.arch);
  const base = `${releaseBase}/v${version}`;
  const checksums = await download(
    `${base}/gitleaks_${version}_checksums.txt`,
    30_000,
  );
  const expected = expectedChecksum(checksums.toString('ascii'), asset);
  const archiveBytes = await download(`${base}/${asset}`, 60_000);
  verifyChecksum(archiveBytes, expected);

  const tempDir = mkdtempSync(join(tmpdir(), 'aidlc-gitleaks-'));
  try {
    const archivePath = join(tempDir, 'release.tar.gz');
    writeFileSync(archivePath, archiveBytes, { flag: 'wx', mode: 0o600 });
    const binary = execFileSync('tar', ['-xOzf', archivePath, 'gitleaks'], {
      maxBuffer: maxDownloadBytes,
    });
    if (binary.length === 0)
      throw new Error('Gitleaks archive binary is empty');
    const destination = options.destination ?? '/usr/local/bin/gitleaks';
    writeFileSync(destination, binary, { mode: 0o755 });
    chmodSync(destination, 0o755);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const version = process.argv[2];
  if (!version || process.argv.length !== 3) {
    throw new Error('Usage: node install-gitleaks.mjs <version>');
  }
  await installGitleaks(version);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
