import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NativeFsBoundary as native } from '../../dist/native-fs.js';
import { readRepositoryFile } from '../../scripts/live-ci-candidate.mjs';

const roots = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function rootFixture() {
  const root = await mkdtemp(join(tmpdir(), 'aidlc-live-candidate-'));
  roots.push(root);
  return root;
}

describe('synthetic live acceptance candidate assembly', () => {
  it('rejects npm credential config before copying it to a remote candidate', async () => {
    const root = await rootFixture();
    await writeFile(
      join(root, '.npmrc'),
      '//registry.example/:_authToken=secret',
    );
    const handle = native.openRoot(root);
    try {
      expect(() => readRepositoryFile(handle, '.npmrc')).toThrow(
        'Refusing a private or unsafe acceptance input',
      );
      expect(() => readRepositoryFile(handle, '.gitleaks.toml')).toThrow(
        'Refusing a private or unsafe acceptance input',
      );
    } finally {
      native.close(handle);
    }
  });

  it('opens files through no-follow directory descriptors and rejects symlinks', async () => {
    const root = await rootFixture();
    const outside = await mkdtemp(join(tmpdir(), 'aidlc-live-outside-'));
    roots.push(outside);
    await writeFile(join(root, 'safe.txt'), 'safe content');
    await mkdir(join(root, 'real'));
    await writeFile(join(root, 'real', 'inside.txt'), 'inside');
    await writeFile(join(outside, 'secret.txt'), 'outside secret');
    await symlink(join(outside, 'secret.txt'), join(root, 'file-link'));
    await symlink(outside, join(root, 'dir-link'));

    const handle = native.openRoot(root);
    try {
      expect(readRepositoryFile(handle, 'safe.txt').toString()).toBe(
        'safe content',
      );
      expect(readRepositoryFile(handle, 'real/inside.txt').toString()).toBe(
        'inside',
      );
      expect(() => readRepositoryFile(handle, 'file-link')).toThrow();
      expect(() => readRepositoryFile(handle, 'dir-link/secret.txt')).toThrow();
    } finally {
      native.close(handle);
    }
  });

  it('rejects oversized input before returning it for temporary copying', async () => {
    const root = await rootFixture();
    await writeFile(join(root, 'large.bin'), Buffer.alloc(128 * 1024, 7));
    const handle = native.openRoot(root);
    try {
      expect(() => readRepositoryFile(handle, 'large.bin', 1024)).toThrow(
        'exceeds size limit',
      );
    } finally {
      native.close(handle);
    }
  });
});
