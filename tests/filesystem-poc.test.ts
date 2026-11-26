import { spawn, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flockSync } from 'fs-ext';
import { afterEach, describe, expect, it } from 'vitest';

const lockProbe = `
const fs = require('node:fs');
const { flockSync } = require('fs-ext');
const fd = fs.openSync(process.argv[1], 'r+');
try {
  flockSync(fd, 'exnb');
  process.stdout.write('LOCKED');
} catch (error) {
  process.stdout.write(error.code || 'LOCK_ERROR');
  process.exitCode = 2;
} finally {
  fs.closeSync(fd);
}
`;

describe('filesystem and advisory lock proof of concept', () => {
  let temporaryDirectory: string | undefined;

  afterEach(async () => {
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
      temporaryDirectory = undefined;
    }
  });

  it('enforces an exclusive inter-process flock and releases it when the descriptor closes', async () => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'aidlc-lock-poc-'));
    const lockPath = join(temporaryDirectory, 'events.jsonl');
    const owner = await open(lockPath, 'wx+', 0o600);

    try {
      flockSync(owner.fd, 'ex');
      const whileLocked = spawnSync(
        process.execPath,
        ['-e', lockProbe, lockPath],
        {
          encoding: 'utf8',
        },
      );
      expect(whileLocked.status).toBe(2);
      expect(whileLocked.stdout).not.toBe('LOCKED');
      expect(whileLocked.stdout).toMatch(/EAGAIN|EWOULDBLOCK/);
    } finally {
      flockSync(owner.fd, 'un');
      await owner.close();
    }

    const afterRelease = spawnSync(
      process.execPath,
      ['-e', lockProbe, lockPath],
      {
        encoding: 'utf8',
      },
    );
    expect(afterRelease.status).toBe(0);
    expect(afterRelease.stdout).toBe('LOCKED');

    const info = await lstat(lockPath);
    expect(info.isFile()).toBe(true);
    expect(info.mode & 0o077).toBe(0);
    expect(info.uid).toBe(process.getuid?.());
  });

  it('releases a kernel flock when its owning process is killed', async () => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'aidlc-kill-poc-'));
    const lockPath = join(temporaryDirectory, 'events.jsonl');
    const file = await open(lockPath, 'wx+', 0o600);
    await file.close();
    const holderCode = `
const fs = require('node:fs');
const { flockSync } = require('fs-ext');
const fd = fs.openSync(process.argv[1], 'r+');
flockSync(fd, 'ex');
process.stdout.write('READY');
setInterval(() => {}, 1000);
`;
    const holder = spawn(process.execPath, ['-e', holderCode, lockPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    holder.stdout.setEncoding('utf8');
    holder.stderr.setEncoding('utf8');
    holder.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const exit = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) =>
      holder.once('exit', (code, signal) => resolve({ code, signal })),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          const onReady = (chunk: string) => {
            stdout += chunk;
            if (stdout.includes('READY')) {
              holder.stdout.off('data', onReady);
              resolve();
            }
          };
          holder.stdout.on('data', onReady);
          holder.once('error', reject);
          holder.once('exit', (code, signal) => {
            reject(
              new Error(
                'Lock holder exited before READY (code ' +
                  code +
                  ', signal ' +
                  signal +
                  '); stderr: ' +
                  stderr,
              ),
            );
          });
          timer = setTimeout(() => {
            reject(
              new Error(
                'Timed out waiting for lock holder READY; stdout: ' +
                  stdout +
                  '; stderr: ' +
                  stderr,
              ),
            );
          }, 5_000);
        }),
        exit.then(({ code, signal }) => {
          throw new Error(
            'Lock holder exited before READY (code ' +
              code +
              ', signal ' +
              signal +
              '); stderr: ' +
              stderr,
          );
        }),
      ]);
      clearTimeout(timer);
      holder.kill('SIGKILL');
      await exit;
    } finally {
      clearTimeout(timer);
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill('SIGKILL');
        await exit;
      }
    }

    const afterExit = spawnSync(process.execPath, ['-e', lockProbe, lockPath], {
      encoding: 'utf8',
    });
    expect(afterExit.status).toBe(0);
    expect(afterExit.stdout).toBe('LOCKED');
  });

  it('writes and syncs a private file, renames evidence, and syncs its directory', async () => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'aidlc-fsync-poc-'));
    const source = join(temporaryDirectory, 'evidence');
    const destination = join(temporaryDirectory, 'quarantine');
    const evidencePath = join(source, 'design.md');
    const parent = await open(temporaryDirectory, constants.O_RDONLY);

    try {
      await mkdir(source, { mode: 0o700 });
      const evidence = await open(evidencePath, 'wx', 0o600);
      try {
        await evidence.writeFile('approved design');
        await evidence.sync();
      } finally {
        await evidence.close();
      }
      const evidenceDirectory = await open(source, constants.O_RDONLY);
      try {
        await evidenceDirectory.sync();
      } finally {
        await evidenceDirectory.close();
      }
      await rename(source, destination);
      await parent.sync();
      expect(await readFile(join(destination, 'design.md'), 'utf8')).toBe(
        'approved design',
      );
      expect((await lstat(join(destination, 'design.md'))).mode & 0o077).toBe(
        0,
      );
    } finally {
      await parent.close();
    }
  });

  it('rejects opening a symlink when O_NOFOLLOW is requested', async () => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'aidlc-nofollow-poc-'));
    const target = join(temporaryDirectory, 'target.txt');
    const link = join(temporaryDirectory, 'link.txt');
    await writeFile(target, 'private');
    await symlink(target, link);

    await expect(
      open(link, constants.O_RDONLY | constants.O_NOFOLLOW),
    ).rejects.toMatchObject({
      code: 'ELOOP',
    });
  });
});
