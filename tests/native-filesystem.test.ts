import { constants as fsConstants } from 'node:fs';
import { createRequire } from 'node:module';
import {
  chmod,
  mkdtemp,
  mkdir,
  realpath,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const native = createRequire(import.meta.url)(
  '../build/Release/ledger_fs.node',
) as {
  openRoot(path: string, createIfMissing?: boolean): object;
  openReadRoot(path: string): object;
  openChild(handle: object, name: string, flags: number): object;
  mkdirChild(handle: object, name: string): void;
  unlinkChild(handle: object, name: string, directory: boolean): void;
  renameChild(handle: object, oldName: string, newName: string): void;
  close(handle: object): void;
  sync(handle: object): void;
  read(handle: object, size: number): string | null;
  write(handle: object, data: string): number;
  tryLock(handle: object, exclusive: boolean): boolean;
  unlock(handle: object): void;
  stat(handle: object): {
    file: boolean;
    directory: boolean;
    uid: number;
    mode: number;
    device: number;
    inode: number;
  };
  writeBytes(handle: object, data: Uint8Array): number;
  readBytes(handle: object, size: number): Buffer | null;
  renameBetween(
    source: object,
    oldName: string,
    destination: object,
    newName: string,
  ): void;
  renameNoReplace(
    source: object,
    oldName: string,
    destination: object,
    newName: string,
  ): void;
};
const roots: string[] = [];
async function root() {
  const path = await realpath(
    await mkdtemp(join(tmpdir(), 'ledger-native-test-')),
  );
  roots.push(path);
  return { path, handle: native.openRoot(path) };
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('native descriptor boundary', () => {
  it('matches Python path resolution at symlink depth limits', async () => {
    const base = await realpath(
      await mkdtemp(join(tmpdir(), 'ledger-link-depth-')),
    );
    roots.push(base);
    const target = join(base, 'target');
    await mkdir(join(target, 'ledger'), { recursive: true, mode: 0o700 });

    for (const form of ['absolute', 'relative'] as const) {
      const depths = form === 'absolute' ? [1, 14, 15, 16] : [1, 15, 31, 32];
      for (const depth of depths) {
        let previous = target;
        for (let index = 0; index < depth; index++) {
          const link = join(base, `${form}-${depth}-${index}`);
          await symlink(
            form === 'absolute' ? previous : basename(previous),
            link,
          );
          previous = link;
        }
        const path = join(previous, 'ledger');
        const python = spawnSync(
          'python3',
          ['-c', 'import os,sys; os.stat(sys.argv[1])', path],
          { encoding: 'utf8' },
        );
        if (python.error) throw python.error;
        const pythonAccepts = python.status === 0;
        let nativeAccepts = false;
        try {
          const handle = native.openRoot(path);
          expect(native.stat(handle).directory).toBe(true);
          native.close(handle);
          nativeAccepts = true;
        } catch {
          nativeAccepts = false;
        }
        expect(nativeAccepts, `${form} symlink chain of length ${depth}`).toBe(
          pythonAccepts,
        );
      }
    }
  });

  it('creates and synchronizes a missing ledger root through its parent descriptor', async () => {
    const { path } = await root();
    const createdPath = join(path, 'new-ledger');
    const handle = native.openRoot(createdPath, true);
    expect(native.stat(handle)).toMatchObject({
      directory: true,
      uid: process.getuid?.(),
      mode: 0o700,
    });
    native.close(handle);
    const reopened = native.openRoot(createdPath);
    expect(native.stat(reopened)).toMatchObject({
      directory: true,
      mode: 0o700,
    });
    native.close(reopened);
  });

  it('opens shared source roots read-only without weakening private ledger roots', async () => {
    const path = await realpath(
      await mkdtemp(join(tmpdir(), 'candidate-root-')),
    );
    roots.push(path);
    await writeFile(join(path, 'source.txt'), 'candidate data');
    await chmod(path, 0o755);

    const handle = native.openReadRoot(path);
    try {
      expect(native.stat(handle).directory).toBe(true);
      expect(() => native.openRoot(path)).toThrow(/validate root/u);
      const file = native.openChild(handle, 'source.txt', fsConstants.O_RDONLY);
      try {
        expect(native.readBytes(file, 128)?.toString()).toBe('candidate data');
        expect(() => native.writeBytes(file, Buffer.from('x'))).toThrow(
          /read-only/u,
        );
      } finally {
        native.close(file);
      }
      expect(() =>
        native.openChild(handle, 'source.txt', fsConstants.O_WRONLY),
      ).toThrow(/read-only/u);
      expect(() => native.mkdirChild(handle, 'forbidden')).toThrow(
        /read-only/u,
      );
      expect(() => native.unlinkChild(handle, 'source.txt', false)).toThrow(
        /read-only/u,
      );
      await expect(readFile(join(path, 'source.txt'), 'utf8')).resolves.toBe(
        'candidate data',
      );
    } finally {
      native.close(handle);
    }
  });

  it('rejects shared-writable source roots', async () => {
    const path = await realpath(
      await mkdtemp(join(tmpdir(), 'candidate-writable-root-')),
    );
    roots.push(path);
    await chmod(path, 0o775);
    expect(() => native.openReadRoot(path)).toThrow(/validate root/u);
  });

  it('rejects symlinks, invalid removal modes, and use after close', async () => {
    const { path, handle } = await root();
    await writeFile(join(path, 'target'), 'x');
    await symlink('target', join(path, 'link'));
    expect(() =>
      native.openChild(handle, 'link', fsConstants.O_RDONLY),
    ).toThrow();
    expect(() =>
      Reflect.apply(native.unlinkChild, undefined, [
        handle,
        'target',
        'directory',
      ]),
    ).toThrow();
    native.close(handle);
    expect(() => native.sync(handle)).toThrow();
    expect(() =>
      native.openChild(handle, 'target', fsConstants.O_RDONLY),
    ).toThrow();
  });

  it('removes files and empty directories relative to the descriptor', async () => {
    const { path, handle } = await root();
    const file = native.openChild(
      handle,
      'file',
      fsConstants.O_CREAT | fsConstants.O_RDWR,
    );
    native.close(file);
    native.unlinkChild(handle, 'file', false);
    native.mkdirChild(handle, 'empty');
    native.renameChild(handle, 'empty', 'renamed');
    native.unlinkChild(handle, 'renamed', true);
    await mkdir(join(path, 'full'));
    await writeFile(join(path, 'full', 'child'), 'x');
    expect(() => native.unlinkChild(handle, 'full', true)).toThrow();
    native.close(handle);
  });

  it('opens a FIFO without blocking before file-type validation', async () => {
    const { path } = await root();
    const fifo = spawnSync('mkfifo', [join(path, 'pipe')], {
      encoding: 'utf8',
    });
    expect(fifo.status).toBe(0);
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `const fs=require('node:fs'); const {createRequire}=require('node:module'); const native=createRequire(process.cwd()+'/package.json')('./build/Release/ledger_fs.node'); const root=native.openRoot(process.argv[1]); const file=native.openChild(root,'pipe',fs.constants.O_RDONLY); console.log(native.stat(file).file?'regular':'not-regular'); native.close(file); native.close(root);`,
        path,
      ],
      { encoding: 'utf8', timeout: 2000 },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe('not-regular');
  });

  it('reads, writes, synchronizes, and locks descriptors nonblockingly', async () => {
    const { handle } = await root();
    const file = native.openChild(
      handle,
      'events',
      fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_APPEND,
    );
    expect(native.stat(file)).toMatchObject({
      file: true,
      directory: false,
      uid: process.getuid?.(),
    });
    expect(native.write(file, 'event\n')).toBe(6);
    expect(native.tryLock(file, true)).toBe(true);
    const contender = native.openChild(handle, 'events', fsConstants.O_RDWR);
    expect(native.tryLock(contender, true)).toBe(false);
    native.unlock(file);
    expect(native.tryLock(contender, true)).toBe(true);
    native.unlock(contender);
    native.close(contender);
    native.close(file);
    const reader = native.openChild(handle, 'events', fsConstants.O_RDONLY);
    expect(native.read(reader, 32)).toBe('event\n');
    expect(native.read(reader, 32)).toBeNull();
    native.close(reader);
    native.close(handle);
  });

  it('writes arbitrary binary bytes without text conversion', async () => {
    const { path, handle } = await root();
    const source = Buffer.from([0, 0xff, 0xc0, 0x80, 0x41]);
    const file = native.openChild(
      handle,
      'binary',
      fsConstants.O_CREAT | fsConstants.O_RDWR,
    );
    expect(native.writeBytes(file, source)).toBe(source.length);
    native.sync(file);
    native.close(file);
    expect(
      await import('node:fs/promises').then(({ readFile }) =>
        readFile(join(path, 'binary')),
      ),
    ).toEqual(source);
    native.close(handle);
  });

  it('publishes nested archives between retained directories without recursive deletion', async () => {
    const { handle } = await root();
    native.mkdirChild(handle, '.capture');
    const temp = native.openChild(
      handle,
      '.capture',
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY,
    );
    native.mkdirChild(temp, 'bundle');
    const bundle = native.openChild(
      temp,
      'bundle',
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY,
    );
    const file = native.openChild(
      bundle,
      'evidence.bin',
      fsConstants.O_CREAT | fsConstants.O_RDWR,
    );
    const payload = Buffer.from([0, 255, 128, 65]);
    native.writeBytes(file, payload);
    native.sync(file);
    native.close(file);
    native.sync(bundle);
    native.close(bundle);
    native.renameBetween(temp, 'bundle', handle, 'published');
    native.sync(handle);
    expect(() =>
      native.renameBetween(temp, 'missing', handle, 'published'),
    ).toThrow();
    const published = native.openChild(
      handle,
      'published',
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY,
    );
    const evidence = native.openChild(
      published,
      'evidence.bin',
      fsConstants.O_RDONLY,
    );
    expect(native.readBytes(evidence, payload.length)).toEqual(payload);
    native.close(evidence);
    native.close(published);
    native.close(temp);
    native.close(handle);
  });

  it('publishes without replacing an existing destination', async () => {
    const { path, handle } = await root();
    await writeFile(join(path, 'source'), 'new');
    await writeFile(join(path, 'destination'), 'existing');
    expect(() =>
      native.renameNoReplace(handle, 'source', handle, 'destination'),
    ).toThrow();
    expect(
      await import('node:fs/promises').then(({ readFile }) =>
        readFile(join(path, 'source'), 'utf8'),
      ),
    ).toBe('new');
    expect(
      await import('node:fs/promises').then(({ readFile }) =>
        readFile(join(path, 'destination'), 'utf8'),
      ),
    ).toBe('existing');
    native.close(handle);
  });

  it('keeps child operations anchored after the root path is replaced', async () => {
    const { path, handle } = await root();
    const moved = `${path}-moved`;
    const replacement = `${path}-replacement`;
    await import('node:fs/promises').then(({ rename }) => rename(path, moved));
    await mkdir(replacement, { mode: 0o700 });
    const file = native.openChild(
      handle,
      'events',
      fsConstants.O_CREAT | fsConstants.O_RDWR,
    );
    native.write(file, 'anchored');
    native.close(file);
    expect(
      await import('node:fs/promises').then(({ readFile }) =>
        readFile(join(replacement, 'events'), 'utf8').catch(() => ''),
      ),
    ).toBe('');
    expect(
      await import('node:fs/promises').then(({ readFile }) =>
        readFile(join(moved, 'events'), 'utf8'),
      ),
    ).toBe('anchored');
    native.close(handle);
    roots.push(moved, replacement);
  });

  it('resolves absolute, relative, nested, and parent-relative ancestor links', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'ledger-links-')));
    roots.push(base);
    const actual = join(base, 'actual');
    await mkdir(join(actual, 'child'), { recursive: true, mode: 0o700 });
    await symlink(actual, join(base, 'absolute'));
    await symlink('actual', join(base, 'relative'));
    await symlink('relative', join(base, 'nested'));
    await mkdir(join(base, 'parent', 'child'), {
      recursive: true,
      mode: 0o700,
    });
    await symlink('../../actual', join(base, 'parent', 'child', 'up'));
    for (const p of [
      join(base, 'absolute', 'child'),
      join(base, 'relative', 'child'),
      join(base, 'nested', 'child'),
      join(base, 'parent', 'child', 'up', 'child'),
    ]) {
      const h = native.openRoot(p);
      const f = native.openChild(
        h,
        'probe',
        fsConstants.O_CREAT | fsConstants.O_RDWR,
      );
      native.close(f);
      native.close(h);
    }
    expect(
      await import('node:fs/promises').then(({ readdir }) =>
        readdir(join(actual, 'child')),
      ),
    ).toContain('probe');
  });

  it('rejects final symlinks, loops, dangling links, and non-directory components', async () => {
    const base = await realpath(
      await mkdtemp(join(tmpdir(), 'ledger-link-errors-')),
    );
    roots.push(base);
    const target = join(base, 'target');
    await mkdir(target, { mode: 0o700 });
    await symlink(target, join(base, 'final'));
    await symlink('loop-b', join(base, 'loop-a'));
    await symlink('loop-a', join(base, 'loop-b'));
    await symlink('missing', join(base, 'dangling'));
    await writeFile(join(base, 'file'), 'x');
    expect(() => native.openRoot(join(base, 'final'))).toThrow();
    expect(() => native.openRoot(join(base, 'loop-a', 'child'))).toThrow();
    expect(() => native.openRoot(join(base, 'dangling', 'child'))).toThrow();
    expect(() => native.openRoot(join(base, 'file', 'child'))).toThrow();
  });

  it('accepts only established directory identities during symlink substitution stress', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'ledger-swap-')));
    roots.push(base);
    const a = join(base, 'a');
    const b = join(base, 'b');
    await mkdir(join(a, 'child'), { recursive: true, mode: 0o700 });
    await mkdir(join(b, 'child'), { recursive: true, mode: 0o700 });
    const link = join(base, 'switch');
    await symlink(a, link);
    const allowedIdentities = new Set<string>();
    for (const path of [join(a, 'child'), join(b, 'child')]) {
      const handle = native.openRoot(path);
      const stat = native.stat(handle);
      allowedIdentities.add(`${stat.device}:${stat.inode}`);
      native.close(handle);
    }
    // This stress test checks returned identities; it does not prove race-free
    // initial resolution or synchronize mutation inside a native syscall.
    let stop = false;
    const swapper = (async () => {
      const fs = await import('node:fs/promises');
      while (!stop) {
        await fs.rename(link, join(base, 'saved')).catch(() => undefined);
        await fs.symlink(a, link).catch(() => undefined);
        await fs.unlink(link).catch(() => undefined);
        await fs.symlink(b, link).catch(() => undefined);
      }
    })();
    const acceptedIdentities: string[] = [];
    let failedResolutions = 0;
    try {
      for (let i = 0; i < 100; i++) {
        try {
          const h = native.openRoot(join(link, 'child'));
          const stat = native.stat(h);
          acceptedIdentities.push(`${stat.device}:${stat.inode}`);
          native.close(h);
        } catch {
          // A changed or temporarily missing link may safely fail closed.
          failedResolutions++;
        }
      }
    } finally {
      stop = true;
      await swapper;
    }
    expect(acceptedIdentities.length + failedResolutions).toBe(100);
    expect(
      acceptedIdentities.every((identity) => allowedIdentities.has(identity)),
    ).toBe(true);
    expect(() => native.openRoot(link)).toThrow();
  });

  it('keeps descriptor identity after relocation when processing retained parents', async () => {
    const { path, handle } = await root();
    const parent = join(path, 'parent');
    const child = join(parent, 'child');
    await mkdir(child, { recursive: true, mode: 0o700 });
    await import('node:fs/promises').then(({ chmod }) => chmod(child, 0o700));
    native.close(handle);
    const physical = native.openRoot(child);
    const moved = `${path}-moved`;
    await import('node:fs/promises').then(({ rename }) =>
      rename(parent, moved),
    );
    const leaf = native.openChild(
      physical,
      'held',
      fsConstants.O_CREAT | fsConstants.O_RDWR,
    );
    native.write(leaf, 'same-directory');
    native.close(leaf);
    expect(
      await import('node:fs/promises').then(({ readFile }) =>
        readFile(join(moved, 'child', 'held'), 'utf8'),
      ),
    ).toBe('same-directory');
    native.close(physical);
    roots.push(moved);
  });
});
