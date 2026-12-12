import { constants as fsConstants } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertWindowsPrivateRoot,
  PortableFsBoundary as fs,
} from '../src/portable-fs.js';

const WINDOWS = process.platform === 'win32';
const RW_CREATE = fsConstants.O_RDWR | fsConstants.O_CREAT;
const directories: string[] = [];

async function workspace(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'aidlc-portable-'));
  directories.push(base);
  return base;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('portable filesystem boundary', () => {
  it('creates a private root and round-trips text and bytes', async () => {
    const root = fs.openRoot(join(await workspace(), 'ledger'), true);
    try {
      expect(fs.stat(root)).toMatchObject({ directory: true, file: false });
      if (!WINDOWS) expect(fs.stat(root).mode & 0o077).toBe(0);
      const file = fs.openChild(
        root,
        'events.jsonl',
        RW_CREATE | fsConstants.O_APPEND,
      );
      try {
        expect(fs.write(file, 'héllo\n')).toBe(Buffer.byteLength('héllo\n'));
        expect(fs.writeBytes(file, Buffer.from([0, 255]))).toBe(2);
        fs.sync(file);
      } finally {
        fs.close(file);
      }
      const reader = fs.openChild(root, 'events.jsonl', fsConstants.O_RDONLY);
      try {
        expect(fs.readBytes(reader, 1024)).toEqual(
          Buffer.concat([Buffer.from('héllo\n'), Buffer.from([0, 255])]),
        );
        expect(fs.read(reader, 10)).toBeNull();
      } finally {
        fs.close(reader);
      }
      fs.sync(root);
    } finally {
      fs.close(root);
    }
  });

  it('rejects traversal names, missing roots and closed handles', async () => {
    const base = await workspace();
    expect(() => fs.openRoot(join(base, 'missing'))).toThrow(
      /No such file or directory/,
    );
    const root = fs.openRoot(join(base, 'ledger'), true);
    for (const name of ['..', '.', 'a/b', '']) {
      expect(() => fs.mkdirChild(root, name)).toThrow(/one child name/);
    }
    if (WINDOWS) {
      expect(() => fs.mkdirChild(root, 'a\\b')).toThrow(/one child name/);
      expect(() => fs.mkdirChild(root, 'a:stream')).toThrow(/one child name/);
    }
    expect(() => fs.openChild(root, 'absent', fsConstants.O_RDONLY)).toThrow(
      /No such file or directory/,
    );
    fs.close(root);
    expect(() => fs.stat(root)).toThrow(/closed/);
  });

  it('enforces read-only roots', async () => {
    const base = await workspace();
    await mkdir(join(base, 'source'), { mode: 0o755 });
    await writeFile(join(base, 'source', 'a.txt'), 'a');
    expect(() => fs.openReadRoot(join(base, 'source'), true)).toThrow(
      /does not support creation/,
    );
    const root = fs.openReadRoot(join(base, 'source'));
    try {
      expect(() => fs.openChild(root, 'a.txt', fsConstants.O_RDWR)).toThrow(
        /read-only/,
      );
      expect(() => fs.mkdirChild(root, 'x')).toThrow(/read-only/);
      const file = fs.openChild(root, 'a.txt', fsConstants.O_RDONLY);
      expect(fs.read(file, 10)).toBe('a');
      fs.close(file);
    } finally {
      fs.close(root);
    }
  });

  it('renames without replacing existing files or directories', async () => {
    const root = fs.openRoot(join(await workspace(), 'ledger'), true);
    try {
      for (const name of ['a', 'b']) {
        const file = fs.openChild(root, name, RW_CREATE | fsConstants.O_EXCL);
        fs.write(file, name);
        fs.close(file);
      }
      expect(() => fs.renameNoReplace(root, 'a', root, 'b')).toThrow(
        /File exists/,
      );
      fs.renameNoReplace(root, 'a', root, 'c');
      expect(fs.statChild(root, 'a')).toBeNull();
      expect(fs.statChild(root, 'c')?.file).toBe(true);

      fs.mkdirChild(root, 'd1');
      fs.mkdirChild(root, 'd2');
      expect(() => fs.renameNoReplace(root, 'd1', root, 'd2')).toThrow(
        /File exists/,
      );
      fs.renameNoReplace(root, 'd1', root, 'd3');
      expect(fs.statChild(root, 'd3')?.directory).toBe(true);
      fs.unlinkChild(root, 'd3', true);
      fs.unlinkChild(root, 'c', false);
      expect(fs.statChild(root, 'c')).toBeNull();
    } finally {
      fs.close(root);
    }
  });

  it('fails closed when an open directory is replaced', async () => {
    const base = await workspace();
    const path = join(base, 'ledger');
    const root = fs.openRoot(path, true);
    try {
      await rename(path, `${path}-moved`);
      await mkdir(path, { mode: 0o700 });
      expect(() => fs.openChild(root, 'x', RW_CREATE)).toThrow(/changed/);
      expect(fs.statChild.bind(fs, root, 'x')).toThrow(/changed/);
    } finally {
      fs.close(root);
    }
  });

  it('gives one handle the exclusive lock until it unlocks or closes', async () => {
    const root = fs.openRoot(join(await workspace(), 'ledger'), true);
    const first = fs.openChild(root, 'events.jsonl', RW_CREATE);
    const second = fs.openChild(root, 'events.jsonl', RW_CREATE);
    try {
      expect(fs.tryLock(first, true)).toBe(true);
      expect(fs.tryLock(second, true)).toBe(false);
      fs.unlock(first);
      expect(fs.tryLock(second, true)).toBe(true);
      expect(fs.tryLock(first, true)).toBe(false);
    } finally {
      fs.close(second);
    }
    try {
      expect(fs.tryLock(first, true)).toBe(true);
    } finally {
      fs.close(first);
      fs.close(root);
    }
  });

  it.skipIf(WINDOWS)(
    'recovers a lock left by a process that died',
    async () => {
      const base = await workspace();
      const root = fs.openRoot(join(base, 'ledger'), true);
      const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      const deadPid = child.pid!;
      await new Promise((resolve) => child.on('exit', resolve));
      await writeFile(
        join(base, 'ledger', '.events.jsonl.lock'),
        `${deadPid}\n`,
      );
      const handle = fs.openChild(root, 'events.jsonl', RW_CREATE);
      try {
        expect(fs.tryLock(handle, true)).toBe(true);
        expect(
          await readFile(join(base, 'ledger', '.events.jsonl.lock'), 'utf8'),
        ).toBe(`${process.pid}\n`);
      } finally {
        fs.close(handle);
        fs.close(root);
      }
    },
  );

  it('only accepts private roots inside LOCALAPPDATA', async () => {
    const base = await workspace();
    const local = join(base, 'AppData', 'Local');
    await mkdir(join(local, 'aidlc'), { recursive: true });
    await mkdir(join(base, 'AppData', 'Local2'), { recursive: true });
    await mkdir(join(base, 'Public'), { recursive: true });
    await symlink(join(base, 'Public'), join(local, 'escape'), 'junction');

    expect(() => assertWindowsPrivateRoot(local, local)).not.toThrow();
    expect(() =>
      assertWindowsPrivateRoot(join(local, 'aidlc'), local),
    ).not.toThrow();
    for (const outside of [
      join(base, 'Public'),
      join(base, 'AppData', 'Local2'),
      join(base, 'AppData'),
      join(local, 'escape'),
    ]) {
      expect(() => assertWindowsPrivateRoot(outside, local)).toThrow(
        /ledger must be inside/,
      );
    }
    expect(() => assertWindowsPrivateRoot(local, undefined)).toThrow(
      /LOCALAPPDATA is not set/,
    );
    expect(() => assertWindowsPrivateRoot(local, 'relative')).toThrow(
      /LOCALAPPDATA is not set/,
    );
  });

  it.runIf(WINDOWS)(
    'refuses a Windows ledger outside LOCALAPPDATA',
    async () => {
      const base = await workspace();
      const local = join(base, 'local');
      const outside = join(base, 'outside');
      await mkdir(local);
      await mkdir(outside);
      const saved = process.env.LOCALAPPDATA;
      process.env.LOCALAPPDATA = local;
      try {
        expect(() => fs.openRoot(join(outside, 'ledger'), true)).toThrow(
          /ledger must be inside/,
        );
        fs.close(fs.openRoot(join(local, 'ledger'), true));
      } finally {
        process.env.LOCALAPPDATA = saved;
      }
    },
  );

  it.skipIf(WINDOWS)(
    'refuses AIDLC_FS_BACKEND=portable outside the test suite',
    () => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AIDLC_FS_BACKEND: 'portable',
      };
      delete env.VITEST;
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', "await import('./dist/native-fs.js')"],
        { cwd: join(import.meta.dirname, '..'), env, encoding: 'utf8' },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('only allowed under the test suite');
    },
  );
});
