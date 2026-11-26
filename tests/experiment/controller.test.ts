import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DockerIsolationProvider } from '../../src/experiment/docker-provider.js';
import {
  ExperimentController,
  type ExperimentRunResult,
} from '../../src/experiment/controller.js';
import { GroupCAiDlcEngine } from '../../src/experiment/aidlc-engine.js';
import { digestCandidateFiles } from '../../src/experiment/candidate.js';
import { createExperimentSchedule } from '../../src/experiment/schedule.js';
import { parseExperimentManifest } from '../../src/experiment/manifest.js';
import { ExperimentStore } from '../../src/experiment/store.js';
import { Ledger } from '../../src/ledger.js';
import { REQUIRED_EVIDENCE } from '../../src/evidence.js';
import { Workflow } from '../../src/workflow.js';
import type { DevelopmentCiBroker } from '../../src/experiment/ci-contract.js';
import {
  issueWorkerSession,
  issueWorkspaceHandle,
  type WorkerExecutionResult,
} from '../../src/experiment/workspace.js';

const enabled = process.env.AIDLC_DOCKER_TEST === '1';
const roots: string[] = [];
const successfulCiBroker: DevelopmentCiBroker = {
  ready: true,
  async execute(request) {
    return {
      status: 'passed',
      candidateSha: 'f'.repeat(40),
      candidateDigest: request.snapshot.digest,
      attempt: request.attempt,
      pipelineVersion: request.pipelineVersion,
      remoteAttempt: 1,
      workflowRunId: 1,
      workflowRevision: '1'.repeat(40),
      queuedMs: 10,
      executionMs: 20,
      message: 'synthetic checks passed',
    };
  },
};
const IMAGE =
  'node@sha256:5a593d74b632d1c6f816457477b6819760e13624455d587eef0fa418c8d0777b';

async function createStarter(
  parent: string,
): Promise<{ root: string; revision: string }> {
  const root = join(parent, 'starter');
  await mkdir(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Milestone Test'], { cwd: root });
  execFileSync(
    'git',
    ['config', 'user.email', 'milestone-test@example.invalid'],
    { cwd: root },
  );
  await writeFile(join(root, 'README.md'), 'Synthetic project starter.\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'Create synthetic starter'], {
    cwd: root,
  });
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  return { root, revision };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('treatment-neutral controller end to end', () => {
  it.skipIf(!enabled)(
    'runs deterministic A, B, and approved C workers under one provider policy and recovers interruption',
    async () => {
      const parent = await mkdtemp(
        join(dirname(process.cwd()), '.aidlc-m2-controller-test-'),
      );
      roots.push(parent);
      const { root: sourceRoot, revision } = await createStarter(parent);
      const brief = 'synthetic no-cost experimental worker task';
      const briefDigest = createHash('sha256').update(brief).digest('hex');
      const manifest = parseExperimentManifest({
        version: 1,
        studyId: 'synthetic-controller-e2e',
        seed: 'controller-seed',
        repetitions: 2,
        groups: ['A', 'B', 'C'],
        developmentCi: {
          provider: 'local-docker',
          pipelineVersion: 'm3-ci-v1',
          configurationDigest: 'a'.repeat(64),
        },
        tasks: [
          {
            taskId: 'task-1',
            difficulty: 'pilot',
            starterRevision: revision,
            briefDigest,
          },
        ],
        limits: {
          wallClockMs: 10_000,
          usage: { metric: 'tokens', maximum: 100, enforcement: 'manual' },
        },
      });
      const schedule = createExperimentSchedule(manifest);
      const provider = await DockerIsolationProvider.open({
        sourceRoot,
        workspaceParent: parent,
        image: IMAGE,
        workerCommand: [
          'node',
          '-e',
          "const fs=require('node:fs');const t=JSON.parse(fs.readFileSync(process.env.EXPERIMENT_TASK_INPUT,'utf8'));const a=t.instructions.includes('Development CI/CD is not assigned');const b=t.instructions.includes('CI integration contract');const c=t.instructions.includes('human approval before coding');if((a&&t.developmentCiAssigned)||(!a&&!b)||(b!==t.developmentCiAssigned)||(c&&!t.developmentCiAssigned))process.exit(11);if(process.env.DEVELOPMENT_CI_ASSIGNED!==(t.developmentCiAssigned?'1':'0'))process.exit(12);if(b&&!t.instructions.includes('run-scoped CI request file'))process.exit(13);if(t.instructions.includes('AI-DLC')&&a)process.exit(14);if(['group','workflow','engine'].some(k=>Object.hasOwn(t,k)))process.exit(15);if(fs.existsSync('/workspace/src/experiment/aidlc-engine.ts')||fs.existsSync('/workspace/.adlc'))process.exit(16);fs.writeFileSync('/workspace/group-marker',c?'C':a?'A':'B');console.log('deterministic-group-ok');",
        ],
        memoryBytes: 128 * 1024 * 1024,
        cpuCount: 1,
        processLimit: 32,
        timeoutMs: manifest.limits.wallClockMs,
        temporaryBytes: 16 * 1024 * 1024,
      });
      const ledger = await Ledger.open(join(parent, 'ledger'));
      const workflow = new Workflow(ledger);
      const workflowRunId = await workflow.create('task-1');
      await workflow.start(workflowRunId);
      const evidenceDirectory = join(ledger.root, workflowRunId, 'inception');
      await mkdir(evidenceDirectory, { mode: 0o700, recursive: true });
      for (const name of REQUIRED_EVIDENCE.inception) {
        await writeFile(
          join(evidenceDirectory, name),
          `synthetic approval fixture: ${name}\n`,
          { mode: 0o600 },
        );
      }
      const digest = await workflow.submit(workflowRunId, 'inception');
      const pending = await workflow.pendingDecision(
        workflowRunId,
        'inception',
      );
      await workflow.decide(
        workflowRunId,
        'inception',
        digest,
        pending.submission.sequence,
        'approve',
        'synthetic controller test',
        'researcher-fixture',
      );

      const controller = await ExperimentController.open(
        ledger.nativeRoot,
        manifest,
        schedule,
        provider,
        { ciBroker: successfulCiBroker },
      );
      const task = { taskId: 'task-1', briefDigest, brief, files: [] };
      for (const group of ['A', 'B'] as const) {
        const attempt = schedule.runs.find(
          (run) => run.group === group && run.repetition === 1,
        );
        if (!attempt) throw new Error(`Missing Group ${group} fixture`);
        const rejected = await controller.run(attempt, task, async () => {
          throw new Error('A/B must not invoke a Group C gate');
        });
        expect(rejected.outcome).toBe('run-rejected');
        expect(rejected.execution).toBeUndefined();
      }
      const cAttempt = schedule.runs.find(
        (run) => run.group === 'C' && run.repetition === 1,
      );
      if (!cAttempt) throw new Error('Missing Group C rejection fixture');
      const missingApproval = await controller.run(cAttempt, task);
      expect(missingApproval.outcome).toBe('run-rejected');
      expect(missingApproval.execution).toBeUndefined();

      const outcomes = new Map<string, string>();
      for (const run of schedule.runs.filter(
        (candidate) => candidate.repetition === 2,
      )) {
        const engine =
          run.group === 'C'
            ? GroupCAiDlcEngine.forScheduledRun(workflow, run)
            : undefined;
        const result = await controller.run(
          run,
          task,
          engine
            ? (handoff) =>
                engine.withCurrentInceptionApproval(workflowRunId, handoff)
            : undefined,
        );
        expect(result.outcome).toBe('run-submitted');
        expect(result.execution?.usage).toBeNull();
        outcomes.set(run.group, result.execution?.stdout ?? '');
      }
      expect([...outcomes.keys()].sort()).toEqual(['A', 'B', 'C']);
      expect(
        [...outcomes.values()].every((output) =>
          output.includes('deterministic-group-ok'),
        ),
      ).toBe(true);

      const interruptedRunId = 'f'.repeat(64);
      const seedStore = ExperimentStore.open(ledger.nativeRoot);
      await seedStore.append({
        runId: interruptedRunId,
        type: 'run-started',
        details: { group: 'A' },
      });
      seedStore.close();
      controller.close();

      const recovered = await ExperimentController.open(
        ledger.nativeRoot,
        manifest,
        schedule,
        provider,
        { ciBroker: successfulCiBroker },
      );
      recovered.close();
      const readStore = ExperimentStore.open(ledger.nativeRoot);
      const events = await readStore.replay();
      readStore.close();
      const recoveredEvents = events.filter(
        (event) => event.runId === interruptedRunId,
      );
      expect(recoveredEvents.map((event) => event.type)).toEqual([
        'run-started',
        'run-unrecoverable-failure',
        'run-stopped',
      ]);
      ledger.close();
    },
    60_000,
  );
});

describe('controller shutdown lifecycle', () => {
  it('keeps the store open until an active run has completed', async () => {
    const parent = await mkdtemp(
      join(tmpdir(), 'aidlc-m2-controller-close-test-'),
    );
    roots.push(parent);
    const ledger = await Ledger.open(join(parent, 'ledger'));
    const brief = 'controlled close lifecycle task';
    const briefDigest = createHash('sha256').update(brief).digest('hex');
    const manifest = parseExperimentManifest({
      version: 1,
      studyId: 'controller-close-lifecycle',
      seed: 'close-seed',
      repetitions: 1,
      groups: ['A', 'B', 'C'],
      developmentCi: {
        provider: 'local-docker',
        pipelineVersion: 'm3-ci-v1',
        configurationDigest: 'a'.repeat(64),
      },
      tasks: [
        {
          taskId: 'close-task',
          difficulty: 'pilot',
          starterRevision: 'a'.repeat(40),
          briefDigest,
        },
      ],
      limits: {
        wallClockMs: 10_000,
        usage: { metric: 'tokens', maximum: 100, enforcement: 'manual' },
      },
    });
    const schedule = createExperimentSchedule(manifest);
    const run = schedule.runs.find((candidate) => candidate.group === 'A');
    if (!run) throw new Error('Group A close-lifecycle fixture is missing');

    const session = issueWorkerSession('close-workspace', 'close-session');
    const workspace = issueWorkspaceHandle('close-provider', 'close-workspace');
    let signalCollect: (() => void) | undefined;
    const collecting = new Promise<void>((resolve) => {
      signalCollect = resolve;
    });
    let finishExecution: ((result: WorkerExecutionResult) => void) | undefined;
    const pendingExecution = new Promise<WorkerExecutionResult>((resolve) => {
      finishExecution = resolve;
    });
    const provider = {
      id: 'close-provider',
      dispatchEnabled: true,
      runTimeoutMs: manifest.limits.wallClockMs,
      async provision() {
        return workspace;
      },
      async launch() {
        return session;
      },
      async snapshotCandidate() {
        return {
          version: 1 as const,
          digest: digestCandidateFiles([]),
          totalBytes: 0,
          files: [],
        };
      },
      async collect() {
        signalCollect?.();
        return pendingExecution;
      },
      async stop() {},
      async recoverInterruptedRuns() {},
      async release() {},
    };
    const store = ExperimentStore.open(ledger.nativeRoot);
    store.initialize(manifest, schedule);
    // Test the public lifecycle methods with a controlled provider while
    // keeping the production store, ledger descriptor, and run path intact.
    const controller = Reflect.construct(ExperimentController, [
      manifest,
      schedule,
      store,
      provider,
      () => '2026-11-26T00:00:00.000Z',
    ]) as ExperimentController;
    let runPromise: Promise<ExperimentRunResult> | undefined;

    try {
      runPromise = controller.run(run, {
        taskId: run.taskId,
        briefDigest,
        brief,
        files: [],
      });
      await collecting;

      let closeError: unknown;
      try {
        controller.close();
      } catch (error) {
        closeError = error;
      }
      finishExecution?.({
        startedAt: '2026-11-26T00:00:01.000Z',
        finishedAt: '2026-11-26T00:00:02.000Z',
        elapsedMs: 1_000,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: 'completed',
        stderr: '',
        usage: null,
      });
      let result: ExperimentRunResult | undefined;
      let runError: unknown;
      try {
        result = await runPromise;
      } catch (error) {
        runError = error;
      }

      expect(closeError).toBeInstanceOf(Error);
      expect(String(closeError)).toContain('while runs are active');
      expect(runError).toBeUndefined();
      expect(result?.outcome).toBe('run-submitted');

      controller.close();
      const reader = ExperimentStore.open(ledger.nativeRoot);
      try {
        const events = await reader.replay();
        expect(events.map((event) => event.type)).toEqual([
          'run-started',
          'staging-not-applicable',
          'artifact-frozen',
          'run-submitted',
          'run-stopped',
        ]);
      } finally {
        reader.close();
      }
      await expect(
        controller.run(run, {
          taskId: run.taskId,
          briefDigest,
          brief,
          files: [],
        }),
      ).rejects.toThrow('Experiment controller is closed');
    } finally {
      finishExecution?.({
        startedAt: '2026-11-26T00:00:01.000Z',
        finishedAt: '2026-11-26T00:00:02.000Z',
        elapsedMs: 1_000,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: 'cleanup',
        stderr: '',
        usage: null,
      });
      await runPromise?.catch(() => undefined);
      try {
        controller.close();
      } catch {
        // Preserve the test failure while still closing the ledger below.
      }
      ledger.close();
    }
  });
});
