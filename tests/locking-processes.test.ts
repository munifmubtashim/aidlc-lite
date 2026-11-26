import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ledger } from '../src/ledger.js';
import { LedgerLock } from '../src/locking.js';
import { Workflow } from '../src/workflow.js';
import { NativeFsBoundary } from '../src/native-fs.js';

const acquisition = vi.hoisted(() => ({
  error: null as Error | null,
  close: null as (() => void) | null,
}));
const ledgers = new Set<Ledger>();

async function openTrackedLedger(root: string): Promise<Ledger> {
  const ledger = await Ledger.open(root);
  ledgers.add(ledger);
  return ledger;
}

vi.mock('../src/native-fs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/native-fs.js')>();
  const native = actual.NativeFsBoundary;
  return {
    ...actual,
    NativeFsBoundary: {
      openRoot: native.openRoot,
      openChild: native.openChild,
      mkdirChild: native.mkdirChild,
      unlinkChild: native.unlinkChild,
      renameChild: native.renameChild,
      sync: native.sync,
      write: native.write,
      stat: native.stat,
      read: native.read,
      readBytes: native.readBytes,
      unlock: native.unlock,
      tryLock: (
        handle: Parameters<typeof native.tryLock>[0],
        exclusive: boolean,
      ) => {
        if (acquisition.error) throw acquisition.error;
        return native.tryLock(handle, exclusive);
      },
      close: (handle: Parameters<typeof native.close>[0]) => {
        const result = native.close(handle);
        acquisition.close?.();
        return result;
      },
    },
  };
});

describe('production ledger locking across independent processes', () => {
  let directory: string | undefined;
  const children = new Set<ReturnType<typeof spawn>>();

  afterEach(async () => {
    acquisition.error = null;
    acquisition.close = null;
    for (const child of children)
      if (child.exitCode === null) child.kill('SIGKILL');
    children.clear();
    for (const ledger of ledgers) ledger.close();
    ledgers.clear();
    if (directory) {
      await rm(directory, { recursive: true, force: true });
      directory = undefined;
    }
  });

  it('serializes concurrent transactions without blocking filesystem progress', async () => {
    directory = await mkdtemp(join(tmpdir(), 'aidlc-process-lock-'));
    const root = join(directory, 'ledger');
    const workflow = new Workflow(await openTrackedLedger(root));
    const runIds: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const runId = await workflow.create(`PROCESS-${index}`);
      await workflow.start(runId);
      runIds.push(runId);
    }

    const worker = `
      import { Ledger } from './dist/ledger.js';
      import { open, unlink } from 'node:fs/promises';
      import { join } from 'node:path';
      const root = process.argv.at(-2);
      const runId = process.argv.at(-1);
      const trace = (message) => process.stdout.write(JSON.stringify({pid:process.pid,runId,stage:message,time:Date.now()})+'\\n');
      trace('starting');
      const ledger = await Ledger.open(root);
      trace('ledger-opened');
      try {
        await ledger.transaction(async (_runs, append) => {
          trace('transaction-entered');
          const marker = join(root, 'callback-active');
          const handle = await open(marker, 'wx');
          try {
            await new Promise((resolve) => setTimeout(resolve, 20));
            await append({ action: 'fail', runId, comments: 'process test' });
            trace('event-appended');
          } finally {
            await handle.close();
            await unlink(marker);
          }
        });
        trace('transaction-complete');
      } finally {
        ledger.close();
        trace('ledger-closed');
      }
    `;
    const workers = runIds.map(
      (runId) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--input-type=module', '-e', worker, root, runId],
            { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
          );
          children.add(child);
          let stderr = '';
          let trace = '';
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`Lock worker timed out for ${runId}`));
          }, 10_000);
          child.stderr.setEncoding('utf8');
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            trace += chunk;
          });
          child.stderr.on('data', (chunk: string) => {
            stderr += chunk;
          });
          child.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.once('exit', (code) => {
            children.delete(child);
            clearTimeout(timer);
            if (code === 0) {
              resolve();
            } else {
              reject(
                new Error(
                  `Lock worker failed (${code}): ${stderr}\nTrace: ${trace}`,
                ),
              );
            }
          });
        }),
    );
    await Promise.all(workers);

    const statusLedger = await openTrackedLedger(root);
    const statuses = await statusLedger.transaction(async (runs) =>
      runIds.map((runId) => runs.get(runId)?.status),
    );
    expect(statuses).toEqual(Array.from({ length: 8 }, () => 'failed'));
  }, 20_000);

  it('propagates a permanent acquisition error and closes the event file', async () => {
    directory = await mkdtemp(join(tmpdir(), 'aidlc-lock-error-'));
    const workflow = new Workflow(await openTrackedLedger(directory));
    await workflow.create('ORIGINAL');
    const path = join(directory, 'events.jsonl');
    const before = await readFile(path);
    const error = Object.assign(new Error('Permanent locking error'), {
      code: 'EIO',
    });
    acquisition.close = vi.fn();
    acquisition.error = error;
    await expect(workflow.create('DENIED')).rejects.toBe(error);
    expect(acquisition.close).toHaveBeenCalledTimes(1);
    expect(await readFile(path)).toEqual(before);
    acquisition.error = null;
    await workflow.create('RECOVERY');
    const recoveryRoot = NativeFsBoundary.openRoot(directory);
    const recovered = await LedgerLock.acquire(recoveryRoot);
    await recovered.release();
    NativeFsBoundary.close(recoveryRoot);
  }, 2_000);

  it('does not starve release behind more waiters than libuv workers', async () => {
    directory = await mkdtemp(join(tmpdir(), 'aidlc-lock-waiters-'));
    const root = NativeFsBoundary.openRoot(directory);
    const holder = await LedgerLock.acquire(root);
    const waiters = Array.from({ length: 8 }, async () => {
      const lock = await LedgerLock.acquire(root);
      await lock.release();
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await holder.release();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(waiters),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Lock waiters starved release')),
            5_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      NativeFsBoundary.close(root);
    }
  }, 8_000);
});
