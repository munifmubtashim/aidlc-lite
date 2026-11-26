import { constants as fsConstants } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REQUIRED_EVIDENCE } from '../../src/evidence.js';
import { Ledger } from '../../src/ledger.js';
import {
  NativeFsBoundary as native,
  type NativeHandle,
} from '../../src/native-fs.js';
import { Workflow } from '../../src/workflow.js';
import { GroupCAiDlcEngine } from '../../src/experiment/aidlc-engine.js';
import { createExperimentSchedule } from '../../src/experiment/schedule.js';
import { parseExperimentManifest } from '../../src/experiment/manifest.js';
import * as PublicApi from '../../src/index.js';

const roots: string[] = [];

function scheduleFor(taskId = 'task-1') {
  return createExperimentSchedule(
    parseExperimentManifest({
      version: 1,
      studyId: 'gate-test',
      seed: 'seed',
      repetitions: 1,
      groups: ['A', 'B', 'C'],
      developmentCi: {
        provider: 'local-docker',
        pipelineVersion: 'm3-ci-v1',
        configurationDigest: 'a'.repeat(64),
      },
      tasks: [
        {
          taskId,
          difficulty: 'pilot',
          starterRevision: 'a'.repeat(40),
          briefDigest: 'b'.repeat(64),
        },
      ],
      limits: {
        wallClockMs: 1000,
        usage: { metric: 'tokens', maximum: 100, enforcement: 'manual' },
      },
    }),
  );
}

function requireGroup<T extends { group: string }>(
  runs: readonly T[],
  group: 'A' | 'B' | 'C',
) {
  const run = runs.find((candidate) => candidate.group === group);
  if (!run) throw new Error(`Expected scheduled Group ${group} run`);
  return run;
}

async function setup() {
  const parent = await mkdtemp(join(tmpdir(), 'aidlc-inception-gate-'));
  roots.push(parent);
  const ledger = await Ledger.open(join(parent, 'ledger'));
  return { parent, ledger, workflow: new Workflow(ledger) };
}

async function approveInception(
  workflow: Workflow,
  root: string,
  taskId: string,
): Promise<string> {
  const runId = await workflow.create(taskId);
  await workflow.start(runId);
  const evidence = join(root, runId, 'inception');
  await mkdir(evidence, { mode: 0o700, recursive: true });
  for (const file of REQUIRED_EVIDENCE.inception) {
    await writeFile(join(evidence, file), `approved fixture: ${file}\n`, {
      mode: 0o600,
    });
  }
  const digest = await workflow.submit(runId, 'inception');
  const pending = await workflow.pendingDecision(runId, 'inception');
  await workflow.decide(
    runId,
    'inception',
    digest,
    pending.submission.sequence,
    'approve',
    'test approval',
    'researcher-fixture',
  );
  return runId;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('Group C inception approval handoff', () => {
  it('requires a matching task and current inception approval', async () => {
    const { ledger, workflow } = await setup();
    try {
      const scheduledC = requireGroup(scheduleFor('task-expected').runs, 'C');
      const engine = GroupCAiDlcEngine.forScheduledRun(workflow, scheduledC);
      const mismatch = await workflow.create('task-other');
      const pending = await workflow.create('task-expected');
      const handoff = vi.fn(async (digest: string) => digest);
      await expect(
        engine.withCurrentInceptionApproval(mismatch, handoff),
      ).rejects.toThrow('matching Group C scheduled task');
      await expect(
        engine.withCurrentInceptionApproval(pending, handoff),
      ).rejects.toThrow('No current inception approval');
      expect(handoff).not.toHaveBeenCalled();
    } finally {
      ledger.close();
    }
  });

  it('holds the ledger lock through the bounded handoff and then releases it', async () => {
    const { ledger, workflow } = await setup();
    let probe: NativeHandle | undefined;
    let finishHandoff: (() => void) | undefined;
    let enteredHandoff: (() => void) | undefined;
    const handoffEntered = new Promise<void>((resolve) => {
      enteredHandoff = resolve;
    });
    const handoffWait = new Promise<void>((resolve) => {
      finishHandoff = resolve;
    });
    try {
      const runId = await approveInception(workflow, ledger.root, 'task-1');
      const scheduledC = requireGroup(scheduleFor().runs, 'C');
      const engine = GroupCAiDlcEngine.forScheduledRun(workflow, scheduledC);
      probe = native.openChild(
        ledger.nativeRoot,
        'events.jsonl',
        fsConstants.O_RDWR | fsConstants.O_APPEND,
      );
      const handoffPromise = engine.withCurrentInceptionApproval(
        runId,
        async (digest) => {
          enteredHandoff?.();
          await handoffWait;
          return digest;
        },
      );

      await handoffEntered;
      expect(native.tryLock(probe, true)).toBe(false);
      finishHandoff?.();
      await expect(handoffPromise).resolves.toMatch(/^[a-f0-9]{64}$/u);
      expect(native.tryLock(probe, true)).toBe(true);
      native.unlock(probe);
    } finally {
      finishHandoff?.();
      if (probe) native.close(probe);
      ledger.close();
    }
  });

  it('does not expose the AI-DLC engine adapter to Groups A or B', async () => {
    const { ledger, workflow } = await setup();
    try {
      const runs = scheduleFor().runs;
      const scheduledA = requireGroup(runs, 'A');
      const scheduledB = requireGroup(runs, 'B');
      expect(() =>
        GroupCAiDlcEngine.forScheduledRun(workflow, scheduledA),
      ).toThrow('AI-DLC workflow is available only to Group C');
      expect(() =>
        GroupCAiDlcEngine.forScheduledRun(workflow, scheduledB),
      ).toThrow('AI-DLC workflow is available only to Group C');
      const runId = await workflow.create('task-1');
      const eventsBefore = await readFile(join(ledger.root, 'events.jsonl'));
      const handoff = vi.fn(async (digest: string) => digest);
      await expect(
        workflow.withInceptionApproval(runId, scheduledA, handoff),
      ).rejects.toThrow('matching Group C scheduled task');
      await expect(
        workflow.withInceptionApproval(runId, scheduledB, handoff),
      ).rejects.toThrow('matching Group C scheduled task');
      expect(handoff).not.toHaveBeenCalled();
      expect(await readFile(join(ledger.root, 'events.jsonl'))).toEqual(
        eventsBefore,
      );
      expect('GroupCAiDlcEngine' in PublicApi).toBe(false);
    } finally {
      ledger.close();
    }
  });
});
