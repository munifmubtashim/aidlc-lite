import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  symlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, promptOn, type CliIO } from '../src/cli.js';
import {
  exists as evidenceExists,
  matchesBundle,
  preserve,
  quarantineBundle,
  snapshot,
} from '../src/evidence.js';
import { FS_BACKEND, NativeFsBoundary as native } from '../src/native-fs.js';
import { Gate, GATES } from '../src/state.js';
import { Ledger } from '../src/ledger.js';

const syncState = vi.hoisted(() => ({
  failDirectory: null as string | null,
  failFileSync: false,
  fileSyncHook: null as (() => Promise<void>) | null,
  directoryCalls: [] as unknown[],
}));

vi.mock('../src/locking.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/locking.js')>();
  return {
    ...actual,
    syncDirectory: async (
      path: Parameters<typeof actual.syncDirectory>[0],
      diagnosticPath?: string,
    ) => {
      const label = diagnosticPath ?? path;
      syncState.directoryCalls.push(label);
      if (syncState.failDirectory === label) {
        throw new Error('Fixture directory sync failure');
      }
      return actual.syncDirectory(path);
    },
    syncFile: async (handle: Parameters<typeof actual.syncFile>[0]) => {
      const hook = syncState.fileSyncHook;
      syncState.fileSyncHook = null;
      if (hook) {
        await hook();
      }
      if (syncState.failFileSync) {
        throw new Error('Fixture file sync failure');
      }
      return actual.syncFile(handle);
    },
  };
});

const GATE_FILES: Record<Gate, readonly string[]> = {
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

interface CommandResult {
  readonly code: number;
  readonly output: string;
  readonly error: string;
}

class Fixture {
  directory = '';
  root = '';
  runId = '';

  async initialize(): Promise<void> {
    this.directory = await realpath(
      await mkdtemp(join(tmpdir(), 'aidlc-workflow-test-')),
    );
    this.root = join(this.directory, 'ledger');
    const created = await this.command('create', ['--task', 'FIXTURE']);
    this.runId = created.output.trim();
  }

  async cleanup(): Promise<void> {
    if (this.directory) {
      await rm(this.directory, { recursive: true, force: true });
    }
  }

  async snapshot(path: string, gate: Gate): Promise<string> {
    const root = native.openRoot(this.root);
    try {
      return await snapshot(
        root,
        path.slice(this.root.length + 1),
        gate,
        this.root,
      );
    } finally {
      native.close(root);
    }
  }

  async command(
    command: string,
    args: readonly string[] = [],
    options: {
      readonly decision?: string;
      readonly onPrompt?: () => Promise<void> | void;
      readonly approver?: string;
      readonly ledger?: string;
    } = {},
  ): Promise<CommandResult> {
    let output = '';
    let error = '';
    let promptNumber = 0;
    const io: CliIO = {
      isInteractive: options.decision !== undefined,
      prompt: async (question) => {
        promptNumber += 1;
        if (promptNumber === 1) {
          await options.onPrompt?.();
        }
        return question.startsWith('Type ')
          ? (options.decision ?? '')
          : 'Fixture reason';
      },
      writeOut: (text) => {
        output += text;
      },
      writeError: (text) => {
        error += text;
      },
      approver: () => options.approver ?? 'researcher-one',
    };
    const code = await main(
      ['--ledger', options.ledger ?? this.root, command, ...args],
      io,
    );
    return { code, output, error };
  }

  runCommand(
    command: string,
    args: readonly string[] = [],
    options: Parameters<Fixture['command']>[2] = {},
  ): Promise<CommandResult> {
    return this.command(command, ['--run', this.runId, ...args], options);
  }

  async stage(gate: Gate, missing?: string): Promise<CommandResult> {
    const folder = join(this.root, this.runId, gate);
    await mkdir(folder, { recursive: true });
    for (const name of GATE_FILES[gate]) {
      if (name !== missing) {
        await writeFile(join(folder, name), 'Synthetic evidence');
      } else {
        await rm(join(folder, name), { force: true });
      }
    }
    return this.runCommand('submit', ['--gate', gate]);
  }

  approve(
    gate: Gate,
    options: { onPrompt?: () => Promise<void> | void; approver?: string } = {},
  ) {
    return this.runCommand('decide', ['--gate', gate], {
      decision: 'approve',
      ...options,
    });
  }

  async events(): Promise<Record<string, unknown>[]> {
    const contents = await readFile(join(this.root, 'events.jsonl'), 'utf8');
    return contents
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  async setEvents(events: readonly Record<string, unknown>[]): Promise<void> {
    await writeFile(
      join(this.root, 'events.jsonl'),
      `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    );
  }
}

let fixture: Fixture;

beforeEach(async () => {
  syncState.failDirectory = null;
  syncState.failFileSync = false;
  syncState.fileSyncHook = null;
  syncState.directoryCalls.length = 0;
  fixture = new Fixture();
  await fixture.initialize();
});

afterEach(async () => {
  await fixture.cleanup();
});

describe('ported Milestone 1 Python regression scenarios', () => {
  it('releases the retained root descriptor and protects active transactions', async () => {
    const ledger = await Ledger.open(fixture.root);
    const rootHandle = ledger.nativeRoot;
    let enterAction!: () => void;
    let releaseAction!: () => void;
    const entered = new Promise<void>((resolve) => {
      enterAction = resolve;
    });
    const actionGate = new Promise<void>((resolve) => {
      releaseAction = resolve;
    });
    const transaction = ledger.transaction(async () => {
      enterAction();
      await actionGate;
      return 'complete';
    });

    await entered;
    expect(() => ledger.close()).toThrow(
      'Cannot close ledger while a transaction is active',
    );
    releaseAction();
    await expect(transaction).resolves.toBe('complete');

    ledger.close();
    expect(() => native.stat(rootHandle)).toThrow(/Invalid or closed/);
    expect(() => ledger.nativeRoot).toThrow('Ledger is closed');
    await expect(ledger.transaction(async () => undefined)).rejects.toThrow(
      'Ledger is closed',
    );
    expect(() => ledger.close()).not.toThrow();
  });

  it('test_ordered_gates_and_human_decision_events', async () => {
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
    expect((await fixture.runCommand('start')).code).toBe(0);
    expect((await fixture.stage('release')).code).toBe(1);
    for (const [index, gate] of GATES.entries()) {
      expect((await fixture.stage(gate)).code).toBe(0);
      expect((await fixture.runCommand('permit', ['--gate', gate])).code).toBe(
        1,
      );
      expect((await fixture.runCommand('decide', ['--gate', gate])).code).toBe(
        1,
      );
      expect(
        (
          await fixture.approve(gate, {
            approver: index === 1 ? 'researcher-two' : 'researcher-one',
          })
        ).code,
      ).toBe(0);
      expect((await fixture.runCommand('permit', ['--gate', gate])).code).toBe(
        0,
      );
    }
    expect((await fixture.runCommand('finish')).code).toBe(0);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'release'])).code,
    ).toBe(1);
    const approvals = (await fixture.events()).filter(
      (event) => event.action === 'decide',
    );
    expect(approvals).toHaveLength(3);
    expect(approvals.map((event) => event.approver)).toEqual([
      'researcher-one',
      'researcher-two',
      'researcher-one',
    ]);
    for (const event of approvals) {
      expect(event.run_id).toBe(fixture.runId);
      expect(event.task_id).toBe('FIXTURE');
      expect(event.comments).toBe('Fixture reason');
      expect(event.approver).toBeTruthy();
      expect(String(event.timestamp).endsWith('+00:00')).toBe(true);
      expect(String(event.digest)).toHaveLength(64);
    }
  });

  it('test_every_documented_evidence_file_is_required', async () => {
    await fixture.runCommand('start');
    for (const gate of GATES) {
      for (const name of GATE_FILES[gate]) {
        expect((await fixture.stage(gate, name)).code).toBe(1);
      }
      expect((await fixture.stage(gate)).code).toBe(0);
      expect((await fixture.approve(gate)).code).toBe(0);
    }
  });

  it('test_evidence_change_during_prompt_denies_decision', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    const plan = join(fixture.root, fixture.runId, 'inception', 'design.md');
    const result = await fixture.runCommand('decide', ['--gate', 'inception'], {
      decision: 'approve',
      onPrompt: () => writeFile(plan, 'Changed during prompt'),
    });
    expect(result.code).toBe(1);
    const log = await readFile(join(fixture.root, 'events.jsonl'), 'utf8');
    expect(log).toContain('"action":"invalidate"');
    expect(log).not.toContain('"action":"decide"');
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
  });

  it('test_replacement_with_same_evidence_requires_a_new_decision', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    const plan = join(fixture.root, fixture.runId, 'inception', 'design.md');
    const result = await fixture.runCommand('decide', ['--gate', 'inception'], {
      decision: 'approve',
      onPrompt: async () => {
        await writeFile(plan, 'Changed during prompt');
        await fixture.runCommand('status');
        expect((await fixture.stage('inception')).code).toBe(0);
      },
    });
    expect(result.code).toBe(1);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
    expect((await fixture.approve('inception')).code).toBe(0);
  });

  it('test_rework_keeps_original_evidence', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    await fixture.approve('inception');
    const oldDigest = (
      await fixture.runCommand('permit', ['--gate', 'inception'])
    ).output.trim();
    await writeFile(
      join(fixture.root, fixture.runId, 'inception', 'design.md'),
      'Revised',
    );
    const submitted = await fixture.runCommand('submit', [
      '--gate',
      'inception',
    ]);
    expect(submitted.code).toBe(0);
    expect(
      await readFile(
        join(fixture.root, 'evidence', oldDigest, 'design.md'),
        'utf8',
      ),
    ).toBe('Synthetic evidence');
    expect(
      await readFile(
        join(fixture.root, 'evidence', submitted.output.trim(), 'design.md'),
        'utf8',
      ),
    ).toBe('Revised');
  });

  it('test_replay_rejects_incomplete_decision', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    await fixture.approve('inception');
    const events = await fixture.events();
    const approval = events.at(-1)!;
    for (const [field, value] of [
      ['timestamp', 'invalid'],
      ['comments', null],
      ['approver', 42],
    ] as const) {
      await fixture.setEvents([
        ...events.slice(0, -1),
        { ...approval, [field]: value },
      ]);
      expect(
        (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
      ).toBe(1);
    }
    const missingId = { ...approval };
    delete missingId.submission_id;
    await fixture.setEvents([...events.slice(0, -1), missingId]);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
  });

  it('rejects impossible calendar dates during ledger replay', async () => {
    const events = await fixture.events();
    await fixture.setEvents([
      { ...events[0], timestamp: '2026-02-30T00:00:00+00:00' },
    ]);
    expect((await fixture.runCommand('status')).code).toBe(1);
  });

  it('matches Python UTC timestamp acceptance for separators and rejects year zero', async () => {
    const [created] = await fixture.events();
    await fixture.setEvents([
      { ...created, timestamp: '2026-01-01 00:00:00,1+00:00' },
    ]);
    expect((await fixture.runCommand('status')).code).toBe(0);
    await fixture.setEvents([
      { ...created, timestamp: '0000-01-01T00:00:00+00:00' },
    ]);
    expect((await fixture.runCommand('status')).code).toBe(1);
  });

  it('rejects invalid gate arguments before creating the ledger directory', async () => {
    const missingRoot = join(fixture.directory, 'not-created');
    const result = await fixture.command(
      'permit',
      ['--run', fixture.runId, '--gate', 'unknown'],
      { ledger: missingRoot },
    );
    expect(result.code).toBe(2);
    await expect(lstat(missingRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects invalid UTF-8 ledger bytes without changing the file', async () => {
    const path = join(fixture.root, 'events.jsonl');
    const original = await readFile(path);
    const damaged = Buffer.concat([original, Buffer.from([0xff])]);
    await writeFile(path, damaged);
    expect((await fixture.runCommand('status')).code).toBe(1);
    expect(await readFile(path)).toEqual(damaged);
  });

  it('rejects a leading UTF-8 BOM in a ledger or an otherwise empty file', async () => {
    const path = join(fixture.root, 'events.jsonl');
    const original = await readFile(path);
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    for (const damaged of [bom, Buffer.concat([bom, original])]) {
      await writeFile(path, damaged);
      expect((await fixture.command('create', ['--task', 'BOM'])).code).toBe(1);
      expect(await readFile(path)).toEqual(damaged);
    }
  });

  it('uses the validated root consistently when the parent path contains a link', async () => {
    const parent = join(fixture.directory, 'parent');
    const child = join(parent, 'child');
    await mkdir(child, { recursive: true });
    const link = join(fixture.directory, 'parent-link');
    await symlink(child, link);
    const original = await fixture.events();
    const result = await fixture.command('create', ['--task', 'PATH'], {
      ledger: `${link}/../ledger`,
    });
    expect(result.code).toBe(0);
    expect(
      await readFile(join(parent, 'ledger', 'events.jsonl'), 'utf8'),
    ).toContain('PATH');
    expect(await fixture.events()).toEqual(original);
    const rootLink = join(fixture.directory, 'root-link');
    await symlink(fixture.root, rootLink);
    for (const suffix of ['/', '/.', '/././']) {
      expect(
        (
          await fixture.command('create', ['--task', 'DENIED'], {
            ledger: `${rootLink}${suffix}`,
          })
        ).code,
      ).toBe(1);
    }
  });

  it('rejects a path that traverses a regular file before a parent component', async () => {
    const regularFile = join(fixture.directory, 'not-a-directory');
    const alternativeRoot = join(fixture.directory, 'ledger');
    await writeFile(regularFile, 'not a directory');
    expect(
      (
        await fixture.command('create', ['--task', 'ALTERNATIVE'], {
          ledger: alternativeRoot,
        })
      ).code,
    ).toBe(0);
    const originalEvents = await readFile(
      join(alternativeRoot, 'events.jsonl'),
    );

    const result = await fixture.command(
      'create',
      ['--task', 'MUST-NOT-SELECT'],
      {
        ledger: `${regularFile}/../ledger`,
      },
    );

    expect(result.code).toBe(1);
    expect(await readFile(join(alternativeRoot, 'events.jsonl'))).toEqual(
      originalEvents,
    );
  });

  it('does not allow fail or exhaust on a pending run', async () => {
    const before = await fixture.events();
    for (const command of ['fail', 'exhaust']) {
      const result = await fixture.runCommand(command, [
        '--reason',
        'Not started',
      ]);
      expect(result.code).toBe(1);
      expect(await fixture.events()).toEqual(before);
    }
  });

  it('rejects an explicit null legacy submission identifier', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    await fixture.approve('inception');
    const history = (await fixture.events()).map((event) => {
      const legacy = { ...event };
      delete legacy.version;
      return legacy;
    });
    await writeFile(
      join(fixture.root, 'legacy-archive-start'),
      'pre-archive\n',
      { mode: 0o644 },
    );
    const omitted = { ...history.at(-1)! };
    delete omitted.submission_id;
    await fixture.setEvents([...history.slice(0, -1), omitted]);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(0);
    const decision = { ...omitted, submission_id: null };
    await fixture.setEvents([...history.slice(0, -1), decision]);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
  });

  it('decodes legacy metadata across native read chunk boundaries', async () => {
    await writeFile(
      join(fixture.root, 'legacy-archive-start'),
      `${' '.repeat(65_535)}\u00a0pre-archive\n`,
      { mode: 0o600 },
    );

    const result = await fixture.runCommand('status', ['--run', fixture.runId]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output).status).toBe('pending');
  });

  it('preserves UTF-8 event text split across native read chunk boundaries', async () => {
    const event = { ...(await fixture.events())[0], task_id: '' };
    const serialized = JSON.stringify(event);
    const taskValueStart =
      serialized.indexOf('"task_id":"') + '"task_id":"'.length;
    const paddingLength =
      65_535 - Buffer.byteLength(serialized.slice(0, taskValueStart));
    const taskId = `${'x'.repeat(paddingLength)}☃`;
    const line = JSON.stringify({ ...event, task_id: taskId });
    const snowmanOffset = Buffer.byteLength(
      line.slice(0, line.indexOf(taskId) + paddingLength),
    );
    expect(snowmanOffset).toBe(65_535);
    await fixture.setEvents([{ ...event, task_id: taskId }]);

    const ledger = await Ledger.open(fixture.root);
    try {
      await ledger.transaction(async (runs) => {
        expect(runs.get(fixture.runId)?.taskId).toBe(taskId);
      });
    } finally {
      ledger.close();
    }
  });

  it('accepts an existing ledger path ending in a parent component', async () => {
    await mkdir(join(fixture.root, 'nested'));
    const ledger = await Ledger.open(join(fixture.root, 'nested', '..'));
    try {
      await ledger.transaction(async (runs) => {
        expect(runs.get(fixture.runId)?.taskId).toBe('FIXTURE');
      });
    } finally {
      ledger.close();
    }
  });

  it('rejects a prompt when its input stream reaches EOF', async () => {
    const { PassThrough } = await import('node:stream');
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = promptOn(input, output, 'Decision: ');
    input.end();
    await expect(pending).rejects.toThrow(
      'Input closed before a response was provided',
    );
  });

  it('test_legacy_approval_and_blank_interruption_remain_readable', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    const digest = await fixture.snapshot(
      join(fixture.root, fixture.runId, 'inception'),
      'inception',
    );
    const entries: Array<[string, Record<string, unknown>]> = [
      ['create', {}],
      ['start', {}],
      ['submit', { phase: 'inception', digest }],
      [
        'decide',
        {
          phase: 'inception',
          digest,
          decision: 'approve',
          approver: 'legacy-researcher',
          comments: 'Approved',
        },
      ],
    ];
    const legacyEvents = (runId: string, selected: typeof entries) =>
      selected.map(([action, fields]) => ({
        run_id: runId,
        task_id: 'FIXTURE',
        action,
        timestamp: '2026-01-01T00:00:00+00:00',
        ...fields,
      }));
    const failedRun = '1'.repeat(32);
    const events = [
      ...legacyEvents(fixture.runId, entries),
      ...legacyEvents(failedRun, [
        ...entries.slice(0, 2),
        ['fail', { comments: '' }],
      ]),
    ];
    await writeFile(
      join(fixture.root, 'events.jsonl'),
      `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    );
    await rm(join(fixture.root, 'evidence'), { recursive: true, force: true });
    await writeFile(
      join(fixture.root, 'legacy-archive-start'),
      'pre-archive\n',
      { mode: 0o644 },
    );
    const permitted = await fixture.runCommand('permit', [
      '--gate',
      'inception',
    ]);
    expect([permitted.code, permitted.output.trim()]).toEqual([0, digest]);
    expect(
      JSON.parse(
        (await fixture.runCommand('status', ['--run', failedRun])).output,
      ).status,
    ).toBe('failed');
    expect((await fixture.runCommand('exhaust', ['--reason', ''])).code).toBe(
      1,
    );
    expect(
      (await fixture.runCommand('exhaust', ['--reason', 'Fixture limit'])).code,
    ).toBe(0);
  });

  it('test_pending_legacy_submission_gets_versioned_decision', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    const events = await fixture.events();
    await fixture.setEvents(
      events.map((event) => {
        const legacy = { ...event };
        delete legacy.version;
        return legacy;
      }),
    );
    await writeFile(
      join(fixture.root, 'legacy-archive-start'),
      'pre-archive\n',
      { mode: 0o644 },
    );
    const result = await fixture.command(
      'decide',
      ['--run', fixture.runId, '--gate', 'inception'],
      {
        decision: 'approve',
      },
    );
    expect(result.code).toBe(0);
    expect(result.output).toContain(
      join(fixture.root, fixture.runId, 'inception'),
    );
    const approval = (await fixture.events()).at(-1)!;
    expect([approval.version, approval.submission_id]).toEqual([2, 3]);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(0);
  });

  it('test_legacy_archive_provenance_is_required_for_authorization', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    await fixture.approve('inception');
    const events = await fixture.events();
    const history = events.map((event) => {
      const legacy = { ...event };
      delete legacy.version;
      return legacy;
    });
    await fixture.setEvents(history);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
    expect((await fixture.events()).at(-1)?.action).toBe('invalidate');
    expect((await fixture.stage('inception')).code).toBe(0);
    expect((await fixture.approve('inception')).code).toBe(0);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(0);

    await fixture.setEvents(history);
    await writeFile(join(fixture.root, 'legacy-archive-start'), '3\n', {
      mode: 0o644,
    });
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(0);
    const withoutId = [...history];
    delete withoutId.at(-1)!.submission_id;
    await fixture.setEvents(withoutId);
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
    await fixture.setEvents(history);
    const archive = join(
      fixture.root,
      'evidence',
      String(history.at(-1)?.digest),
    );
    await rm(archive, { recursive: true, force: true });
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
  });

  it('test_legacy_cutoff_cannot_extend_into_versioned_or_missing_history', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    await fixture.approve('inception');
    const original = await fixture.events();
    const legacy = original.map((event) => {
      const prior = { ...event };
      delete prior.version;
      return prior;
    });
    await rm(join(fixture.root, 'evidence', String(legacy.at(-1)?.digest)), {
      recursive: true,
      force: true,
    });
    const versionedCreate = { ...original[0], run_id: '2'.repeat(32) };
    const history = [...legacy, versionedCreate];
    const serialized = `${history.map((event) => JSON.stringify(event)).join('\n')}\n`;
    await writeFile(join(fixture.root, 'events.jsonl'), serialized);
    const cutoff = join(fixture.root, 'legacy-archive-start');
    for (const value of ['5', '99']) {
      await writeFile(cutoff, value);
      expect(
        await fixture.runCommand('permit', ['--gate', 'inception']),
      ).toMatchObject({
        code: 1,
        output: '',
      });
      expect(await readFile(join(fixture.root, 'events.jsonl'), 'utf8')).toBe(
        serialized,
      );
    }
  });

  it('test_replay_rejects_legacy_events_after_versioned_entries', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    const events = await fixture.events();
    const last = { ...events.at(-1)! };
    delete last.version;
    await fixture.setEvents([...events.slice(0, -1), last]);
    expect((await fixture.runCommand('status')).code).toBe(1);
  });

  it('test_archive_change_during_prompt_cancels_decision', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    const digest = await fixture.snapshot(
      join(fixture.root, fixture.runId, 'inception'),
      'inception',
    );
    const archived = join(fixture.root, 'evidence', digest, 'design.md');
    const result = await fixture.runCommand('decide', ['--gate', 'inception'], {
      decision: 'approve',
      onPrompt: () => writeFile(archived, 'Changed archive'),
    });
    expect(result.code).toBe(1);
    const log = await readFile(join(fixture.root, 'events.jsonl'), 'utf8');
    expect(log).toContain('"action":"invalidate"');
    expect(log).not.toContain('"action":"decide"');
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
  });

  it('test_unavailable_archive_denies_approval_and_permission', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    const active = join(fixture.root, fixture.runId, 'inception');
    const digest = await fixture.snapshot(active, 'inception');
    expect(
      (await fixture.command('quarantine', ['--digest', digest])).code,
    ).toBe(1);
    await writeFile(
      join(fixture.root, 'evidence', digest, 'design.md'),
      'Altered archive',
    );
    expect((await fixture.approve('inception')).code).toBe(1);
    const quarantined = await fixture.command('quarantine', [
      '--digest',
      digest,
    ]);
    expect(quarantined.code).toBe(0);
    expect(
      await readFile(join(quarantined.output.trim(), 'design.md'), 'utf8'),
    ).toBe('Altered archive');
    for (const gate of GATES) {
      expect((await fixture.stage(gate)).code).toBe(0);
      expect((await fixture.approve(gate)).code).toBe(0);
    }
    await rm(join(fixture.root, 'evidence', digest), {
      recursive: true,
      force: true,
    });
    expect(
      (await fixture.runCommand('permit', ['--gate', 'release'])).code,
    ).toBe(1);
    expect(
      JSON.parse((await fixture.runCommand('status')).output).approvals,
    ).toEqual({});
  });

  it('test_recapturing_missing_archive_does_not_restore_other_run_approval', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    await fixture.approve('inception');
    const original = fixture.runId;
    const digest = (
      await fixture.runCommand('permit', ['--gate', 'inception'])
    ).output.trim();
    await rm(join(fixture.root, 'evidence', digest), {
      recursive: true,
      force: true,
    });
    fixture.runId = (
      await fixture.command('create', ['--task', 'FIXTURE'])
    ).output.trim();
    await fixture.runCommand('start');
    expect((await fixture.stage('inception')).code).toBe(0);
    expect(
      (await lstat(join(fixture.root, 'evidence', digest))).isDirectory(),
    ).toBe(true);
    expect(
      (
        await fixture.command('permit', [
          '--run',
          original,
          '--gate',
          'inception',
        ])
      ).code,
    ).toBe(1);
  });

  it('test_quarantine_revokes_approval_as_first_action_after_damage', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    await fixture.approve('inception');
    const digest = (
      await fixture.runCommand('permit', ['--gate', 'inception'])
    ).output.trim();
    await writeFile(
      join(fixture.root, 'evidence', digest, 'design.md'),
      'Damaged evidence',
    );
    expect(
      (await fixture.command('quarantine', ['--digest', digest])).code,
    ).toBe(0);
    const event = (await fixture.events()).at(-1)!;
    expect([event.action, event.run_id, event.digest]).toEqual([
      'invalidate',
      fixture.runId,
      digest,
    ]);
  });

  it('test_quarantine_sync_failure_reports_both_paths', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    const digest = await fixture.snapshot(
      join(fixture.root, fixture.runId, 'inception'),
      'inception',
    );
    const archive = join(fixture.root, 'evidence');
    const bundle = join(archive, digest);
    await writeFile(join(bundle, 'design.md'), 'Damaged evidence');
    syncState.failDirectory = archive;
    const result = await fixture.command('quarantine', ['--digest', digest]);
    expect(result.code).toBe(1);
    const destination = (await readdir(archive)).find((name) =>
      name.startsWith(`quarantine-${digest}-`),
    );
    expect(destination).toBeDefined();
    expect(result.error).toContain(
      `moving ${bundle} to ${join(archive, destination!)}`,
    );
    expect(
      await readFile(join(archive, destination!, 'design.md'), 'utf8'),
    ).toBe('Damaged evidence');
  });

  it('retains incomplete evidence after a source change without submitting', async () => {
    await fixture.runCommand('start');
    const ledgerBefore = await readFile(join(fixture.root, 'events.jsonl'));
    const source = join(
      fixture.root,
      fixture.runId,
      'inception',
      'requirements.md',
    );
    syncState.fileSyncHook = () => writeFile(source, 'Changed during capture');
    const result = await fixture.stage('inception');
    expect(result.code).toBe(1);
    expect(await readFile(join(fixture.root, 'events.jsonl'))).toEqual(
      ledgerBefore,
    );
    const retained = (await readdir(join(fixture.root, 'evidence'))).find(
      (name) => name.startsWith('.capture-'),
    );
    expect(retained).toBeDefined();
    expect(result.error).toContain(`incomplete temporary archive retained at`);
    expect(result.error).toContain(retained!);
    const root = native.openRoot(fixture.root);
    try {
      expect(evidenceExists(root, `evidence/${retained!}`)).toBe(false);
      expect(
        await matchesBundle(
          root,
          `evidence/${retained!}`,
          'inception',
          'not-a-digest',
          fixture.root,
        ),
      ).toBe(false);
    } finally {
      native.close(root);
    }
    expect((await fixture.stage('inception')).code).toBe(0);
  });

  // Windows refuses to rename a folder while a file in it is open, so this
  // swap cannot happen there.
  it.skipIf(process.platform === 'win32')(
    'preserves a replacement temporary archive and its contents on capture failure',
    async () => {
      await fixture.runCommand('start');
      const ledgerBefore = await readFile(join(fixture.root, 'events.jsonl'));
      let replacementName = '';
      let movedOriginal = '';
      syncState.fileSyncHook = async () => {
        const archive = join(fixture.root, 'evidence');
        const temporary = (await readdir(archive)).find((name) =>
          name.startsWith('.capture-'),
        );
        expect(temporary).toBeDefined();
        replacementName = temporary!;
        movedOriginal = `${temporary}.retained`;
        await rename(join(archive, temporary!), join(archive, movedOriginal));
        await mkdir(join(archive, temporary!));
        await writeFile(
          join(archive, temporary!, 'replacement-sentinel'),
          'must survive',
        );
      };

      const result = await fixture.stage('inception');
      expect(result.code).toBe(1);
      expect(result.error).toContain(
        `incomplete temporary archive retained at ${join(fixture.root, 'evidence', replacementName)}`,
      );
      expect(await readFile(join(fixture.root, 'events.jsonl'))).toEqual(
        ledgerBefore,
      );
      expect(
        await readFile(
          join(
            fixture.root,
            'evidence',
            replacementName,
            'replacement-sentinel',
          ),
          'utf8',
        ),
      ).toBe('must survive');
      expect(
        await readdir(join(fixture.root, 'evidence', movedOriginal)),
      ).toContain('requirements.md');

      const root = native.openRoot(fixture.root);
      try {
        expect(evidenceExists(root, `evidence/${replacementName}`)).toBe(false);
        expect(
          await matchesBundle(
            root,
            `evidence/${replacementName}`,
            'inception',
            'not-a-digest',
            fixture.root,
          ),
        ).toBe(false);
      } finally {
        native.close(root);
      }
      expect((await fixture.stage('inception')).code).toBe(0);
      expect(
        (await fixture.command('status', ['--run', fixture.runId])).code,
      ).toBe(0);
    },
  );

  it('creates a missing root before its first descriptor-anchored transaction', async () => {
    const freshRoot = join(fixture.directory, 'new-ledger');
    syncState.directoryCalls.length = 0;
    expect(
      (
        await fixture.command('create', ['--task', 'FIXTURE'], {
          ledger: freshRoot,
        })
      ).code,
    ).toBe(0);
    expect(syncState.directoryCalls).toEqual([freshRoot]);
    expect(await readFile(join(freshRoot, 'events.jsonl'), 'utf8')).toContain(
      'FIXTURE',
    );
  });

  // Descriptor-retention guarantees belong to the POSIX addon; the portable
  // backend fails closed instead (tests/portable-filesystem.test.ts).
  it.skipIf(FS_BACKEND === 'portable')(
    'keeps evidence publication and quarantine on the retained ledger identity',
    async () => {
      await fixture.runCommand('start');
      await fixture.stage('inception');
      const retained = native.openRoot(fixture.root);
      let movedRoot = `${fixture.root}-moved`;
      const movedParent = `${fixture.directory}-ancestor-moved`;
      const replacementBytes = Buffer.from([0, 0xff, 0xc0, 0x80, 0x41]);
      try {
        await writeFile(
          join(fixture.root, fixture.runId, 'inception', 'design.md'),
          replacementBytes,
        );
        const relativeSource = join(fixture.runId, 'inception');
        const digest = await snapshot(
          retained,
          relativeSource,
          'inception',
          fixture.root,
        );
        await rename(fixture.root, movedRoot);
        await mkdir(fixture.root, { mode: 0o700 });

        await preserve(
          retained,
          relativeSource,
          'evidence',
          'inception',
          digest,
          fixture.root,
        );

        const archivedPath = join(movedRoot, 'evidence', digest);
        expect(await readFile(join(archivedPath, 'design.md'))).toEqual(
          replacementBytes,
        );
        expect(
          await matchesBundle(
            retained,
            `evidence/${digest}`,
            'inception',
            digest,
            fixture.root,
          ),
        ).toBe(true);
        expect(await evidenceExists(retained, `evidence/${digest}`)).toBe(true);
        expect(await readdir(fixture.root)).toEqual([]);

        await rename(fixture.directory, movedParent);
        await mkdir(fixture.directory, { mode: 0o700 });
        movedRoot = join(movedParent, 'ledger-moved');
        expect(await readdir(fixture.directory)).toEqual([]);

        const quarantined = await quarantineBundle(
          retained,
          'evidence',
          digest,
          fixture.root,
        );
        expect(
          await readFile(join(movedRoot, quarantined, 'design.md')),
        ).toEqual(replacementBytes);
        expect(
          await readdir(join(fixture.root, 'evidence')).catch(() => []),
        ).toEqual([]);
      } finally {
        native.close(retained);
        await rm(movedParent, { recursive: true, force: true });
      }
    },
  );

  (FS_BACKEND === 'portable' ? it.skip : it).each([
    'ledger root',
    'ancestor directory',
  ])(
    'keeps production transaction events and locking on the retained identity after %s replacement',
    async (replacement) => {
      const ledger = await Ledger.open(fixture.root);
      const replacementEvents = Buffer.from('replacement-sentinel\n');
      let originalRoot = fixture.root;
      let movedPath = '';
      const runId = 'b'.repeat(32);

      try {
        await ledger.transaction(async (_runs, append) => {
          if (replacement === 'ledger root') {
            movedPath = join(fixture.directory, 'ledger-original');
            await rename(fixture.root, movedPath);
            originalRoot = movedPath;
            await mkdir(fixture.root, { mode: 0o700 });
            await chmod(fixture.root, 0o700);
          } else {
            movedPath = `${fixture.directory}-original`;
            await rename(fixture.directory, movedPath);
            await mkdir(fixture.directory, { mode: 0o700 });
            await chmod(fixture.directory, 0o700);
            originalRoot = join(movedPath, 'ledger');
            await mkdir(fixture.root, { mode: 0o700 });
            await chmod(fixture.root, 0o700);
          }

          await writeFile(
            join(fixture.root, 'events.jsonl'),
            replacementEvents,
            { mode: 0o600 },
          );

          const retainedRoot = native.openRoot(originalRoot);
          const retainedEvents = native.openChild(
            retainedRoot,
            'events.jsonl',
            fsConstants.O_RDWR,
          );
          try {
            expect(native.tryLock(retainedEvents, true)).toBe(false);
          } finally {
            native.close(retainedEvents);
            native.close(retainedRoot);
          }

          const replacementRoot = native.openRoot(fixture.root);
          const replacementEventHandle = native.openChild(
            replacementRoot,
            'events.jsonl',
            fsConstants.O_RDWR,
          );
          try {
            expect(native.tryLock(replacementEventHandle, true)).toBe(true);
            native.unlock(replacementEventHandle);
          } finally {
            native.close(replacementEventHandle);
            native.close(replacementRoot);
          }

          await append({ action: 'create', runId, task_id: 'retained-root' });
        });

        const originalLog = await readFile(
          join(originalRoot, 'events.jsonl'),
          'utf8',
        );
        expect(
          JSON.parse(originalLog.trimEnd().split('\n').at(-1)!),
        ).toMatchObject({
          action: 'create',
          run_id: runId,
          task_id: 'retained-root',
        });
        expect(await readFile(join(fixture.root, 'events.jsonl'))).toEqual(
          replacementEvents,
        );

        await ledger.transaction(async (runs) => {
          expect(runs.has(runId)).toBe(true);
        });
      } finally {
        ledger.close();
        if (movedPath) await rm(movedPath, { recursive: true, force: true });
      }
    },
  );

  it('test_directory_sync_failure_does_not_append_run', async () => {
    const before = await readFile(join(fixture.root, 'events.jsonl'));
    syncState.failDirectory = fixture.root;
    const result = await fixture.command('create', ['--task', 'FIXTURE']);
    expect(result.code).toBe(1);
    expect(await readFile(join(fixture.root, 'events.jsonl'))).toEqual(before);
  });

  it('test_file_sync_failure_reports_the_replayable_run_id', async () => {
    syncState.failFileSync = true;
    const result = await fixture.command('create', ['--task', 'FIXTURE']);
    expect(result.code).toBe(1);
    expect(result.error).toContain('Outcome uncertain for create on run');
    const event = (await fixture.events()).at(-1)!;
    expect(result.error).toContain(String(event.run_id));
    expect(
      (await fixture.command('status', ['--run', String(event.run_id)])).code,
    ).toBe(0);
  });

  it('test_permit_requires_successful_sync_after_uncertain_approval', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    syncState.failFileSync = true;
    expect((await fixture.approve('inception')).code).toBe(1);
    expect(
      JSON.parse((await fixture.runCommand('status')).output).approvals,
    ).toHaveProperty('inception');
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(1);
    syncState.failFileSync = false;
    expect(
      (await fixture.runCommand('permit', ['--gate', 'inception'])).code,
    ).toBe(0);
  });

  it('test_edited_plan_revokes_downstream_approvals', async () => {
    await fixture.runCommand('start');
    for (const gate of GATES) {
      expect((await fixture.stage(gate)).code).toBe(0);
      expect((await fixture.approve(gate)).code).toBe(0);
    }
    await writeFile(
      join(fixture.root, fixture.runId, 'inception', 'design.md'),
      'Changed',
    );
    expect(
      (await fixture.runCommand('permit', ['--gate', 'release'])).code,
    ).toBe(1);
    const status = JSON.parse((await fixture.runCommand('status')).output);
    expect(status.next_gate).toBe('inception');
    expect(status.approvals).toEqual({});
    expect(status.status).toBe('rework required');
    expect((await fixture.runCommand('finish')).code).toBe(1);
  });

  it('test_pending_edit_blocks_decision', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    await rm(join(fixture.root, fixture.runId, 'inception', 'tasks.md'));
    expect((await fixture.approve('inception')).code).toBe(1);
    expect(JSON.parse((await fixture.runCommand('status')).output).status).toBe(
      'rework required',
    );
  });

  it('test_rework_then_rejection', async () => {
    await fixture.runCommand('start');
    await fixture.stage('inception');
    expect(
      (
        await fixture.runCommand('decide', ['--gate', 'inception'], {
          decision: 'rework',
        })
      ).code,
    ).toBe(0);
    expect((await fixture.stage('inception')).code).toBe(0);
    expect(
      (
        await fixture.runCommand('decide', ['--gate', 'inception'], {
          decision: 'reject',
        })
      ).code,
    ).toBe(0);
    expect((await fixture.stage('inception')).code).toBe(1);
  });

  it('test_failed_and_exhausted_runs_remain_in_ledger', async () => {
    for (const [command, status] of [
      ['fail', 'failed'],
      ['exhaust', 'budget exhausted'],
    ] as const) {
      const runId = (
        await fixture.command('create', ['--task', 'FIXTURE'])
      ).output.trim();
      expect(runId).not.toBe(fixture.runId);
      await fixture.command('start', ['--run', runId]);
      expect(
        (
          await fixture.command(command, [
            '--run',
            runId,
            '--reason',
            'Fixture',
          ])
        ).code,
      ).toBe(0);
      expect(
        JSON.parse((await fixture.command('status', ['--run', runId])).output)
          .status,
      ).toBe(status);
    }
  });

  it('test_nonprivate_root_and_corrupted_log_fail_closed', async () => {
    // Windows has no POSIX mode bits; its profile ACL is the privacy check.
    if (process.platform !== 'win32') {
      const { chmod } = await import('node:fs/promises');
      await chmod(fixture.root, 0o755);
      expect((await fixture.runCommand('start')).code).toBe(1);
      await chmod(fixture.root, 0o700);
    }
    await writeFile(join(fixture.root, 'events.jsonl'), '{"action":', {
      flag: 'a',
    });
    expect((await fixture.runCommand('start')).code).toBe(1);
  });
});
