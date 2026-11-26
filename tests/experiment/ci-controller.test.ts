import { randomUUID, createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ledger } from '../../src/ledger.js';
import { ExperimentController } from '../../src/experiment/controller.js';
import { DevelopmentCiService } from '../../src/experiment/ci-service.js';
import type {
  CandidateSnapshot,
  CiExecutionRequest,
  DevelopmentCiBroker,
} from '../../src/experiment/ci-contract.js';
import { snapshotCandidate } from '../../src/experiment/candidate.js';
import type { StagingResult } from '../../src/experiment/staging.js';
import type { TaskStagingConfig } from '../../src/experiment/manifest.js';
import { parseExperimentManifest } from '../../src/experiment/manifest.js';
import { createExperimentSchedule } from '../../src/experiment/schedule.js';
import { ExperimentStore } from '../../src/experiment/store.js';
import {
  issueWorkerSession,
  issueWorkspaceHandle,
  type WorkerDispatchRequest,
  type WorkerExecutionResult,
} from '../../src/experiment/workspace.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('treatment-neutral CI controller', () => {
  it('keeps CI out of A and gives B/C the same run-scoped feedback and artifact integrity', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'aidlc-m3-controller-'));
    roots.push(parent);
    const ledger = await Ledger.open(join(parent, 'ledger'));
    const brief = 'synthetic controller CI task';
    const briefDigest = createHash('sha256').update(brief).digest('hex');
    const manifest = parseExperimentManifest({
      version: 1,
      studyId: 'm3-ci-controller',
      seed: 'm3-seed',
      repetitions: 1,
      groups: ['A', 'B', 'C'],
      developmentCi: {
        provider: 'local-docker',
        pipelineVersion: 'm3-ci-v1',
        configurationDigest: 'a'.repeat(64),
      },
      tasks: [
        {
          taskId: 'ci-task',
          difficulty: 'synthetic',
          starterRevision: 'a'.repeat(40),
          briefDigest,
          staging: {
            dockerfile: 'Dockerfile',
            smokeCommand: ['node', '-e', 'process.exit(0)'],
          },
        },
      ],
      limits: {
        wallClockMs: 60_000,
        usage: { metric: 'tokens', maximum: 100, enforcement: 'manual' },
      },
    });
    const schedule = createExperimentSchedule(manifest);
    const candidateDirectory = join(parent, 'candidate');
    await mkdir(candidateDirectory);
    await writeFile(join(candidateDirectory, 'app.js'), 'console.log("ok");\n');
    await writeFile(join(candidateDirectory, 'Dockerfile'), 'FROM node:24\n');
    const candidate: CandidateSnapshot =
      await snapshotCandidate(candidateDirectory);
    const requests: CiExecutionRequest[] = [];
    const stages: StagingResult[] = [];
    const broker: DevelopmentCiBroker = {
      ready: true,
      async execute(request, onState) {
        requests.push(request);
        await onState?.({
          status: 'queued',
          workflowRunId: null,
          workflowRevision: null,
          queuedMs: null,
        });
        await onState?.({
          status: 'running',
          workflowRunId: 100 + requests.length,
          workflowRevision: '1'.repeat(40),
          queuedMs: 5,
        });
        return {
          status: 'passed',
          candidateSha: 'f'.repeat(40),
          candidateDigest: request.snapshot.digest,
          attempt: request.attempt,
          pipelineVersion: request.pipelineVersion,
          remoteAttempt: 1,
          workflowRunId: 10 + requests.length,
          workflowRevision: '1'.repeat(40),
          queuedMs: 5,
          executionMs: 15,
          message: 'same shared checks passed',
        };
      },
    };
    const store = ExperimentStore.open(ledger.nativeRoot);
    store.initialize(manifest, schedule);
    const sessionById = new Map<string, WorkerDispatchRequest>();
    const provider = {
      id: 'synthetic-test-provider',
      dispatchEnabled: true,
      runTimeoutMs: manifest.limits.wallClockMs,
      async provision() {
        return issueWorkspaceHandle('synthetic-test-provider', randomUUID());
      },
      async launch(_workspace: unknown, request: WorkerDispatchRequest) {
        const session = issueWorkerSession(
          'synthetic-test-workspace',
          randomUUID(),
        );
        sessionById.set(session.id, request);
        return session;
      },
      async collect(
        session: ReturnType<typeof issueWorkerSession>,
        options?: {
          onCiRequest: (
            request: { version: 1; requestId: string; sequence: number },
            snapshot: CandidateSnapshot,
          ) => Promise<unknown>;
        },
      ) {
        const dispatch = sessionById.get(session.id);
        if (!dispatch) throw new Error('Unknown test session');
        if (dispatch.instructions.developmentCiAssigned) {
          const result = await options?.onCiRequest(
            { version: 1, requestId: randomUUID(), sequence: 1 },
            candidate,
          );
          expect(result).toMatchObject({ status: 'passed' });
        } else {
          expect(options).toBeUndefined();
        }
        const now = new Date().toISOString();
        return {
          startedAt: now,
          finishedAt: now,
          elapsedMs: 10,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: 'synthetic worker complete',
          stderr: '',
          usage: null,
        } satisfies WorkerExecutionResult;
      },
      async snapshotCandidate() {
        return candidate;
      },
      async stageCandidate(
        runId: string,
        snapshotInput: CandidateSnapshot,
        staging: TaskStagingConfig,
        timeoutMs: number,
      ) {
        expect(runId).toMatch(/^[a-f0-9]{64}$/u);
        expect(snapshotInput.digest).toBe(candidate.digest);
        expect(staging.dockerfile).toBe('Dockerfile');
        expect(timeoutMs).toBeGreaterThan(0);
        const result: StagingResult = {
          status: 'passed',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          elapsedMs: 5,
          candidateDigest: snapshotInput.digest,
          imageTag: `aidlc-stage:${runId.slice(0, 12)}`,
          smokeCommand: staging.smokeCommand,
          smokeExitCode: 0,
          cleanupSucceeded: true,
          message: 'synthetic smoke passed',
        };
        stages.push(result);
        return result;
      },
      async stop() {},
      async recoverInterruptedRuns() {},
      async release() {},
    };
    const controller = Reflect.construct(ExperimentController, [
      manifest,
      schedule,
      store,
      provider,
      () => new Date().toISOString(),
      manifest.developmentCi.configurationDigest,
      new DevelopmentCiService(
        store,
        broker,
        Date.now,
        () => 0,
        'local-docker',
        'a'.repeat(64),
      ),
    ]) as ExperimentController;
    const task = { taskId: 'ci-task', briefDigest, brief, files: [] };

    try {
      const results = [];
      for (const group of ['A', 'B', 'C'] as const) {
        const run = schedule.runs.find((item) => item.group === group);
        if (!run) throw new Error(`Missing Group ${group}`);
        const result = await controller.run(
          run,
          task,
          group === 'C'
            ? async (handoff) => handoff('approved-fixture')
            : undefined,
          group === 'C'
            ? async (handoff) => handoff('release-approved-fixture')
            : undefined,
        );
        results.push(result);
      }
      expect(results.map((result) => result.outcome)).toEqual([
        'run-submitted',
        'run-submitted',
        'run-submitted',
      ]);
      expect(requests).toHaveLength(4);
      expect(stages).toHaveLength(3);
      expect(requests.map((request) => request.taskId)).toEqual(
        Array(4).fill('ci-task'),
      );
      expect(
        requests.every(
          (request) => request.snapshot.digest === candidate.digest,
        ),
      ).toBe(true);
      expect(
        requests.some((request) => 'group' in request || 'token' in request),
      ).toBe(false);

      const reader = ExperimentStore.open(ledger.nativeRoot);
      try {
        const events = await reader.replay();
        const ciEvents = events.filter((event) => event.type.startsWith('ci-'));
        expect(
          ciEvents.filter((event) => event.type === 'ci-requested'),
        ).toHaveLength(4);
        expect(
          ciEvents.filter((event) => event.type === 'ci-queued'),
        ).toHaveLength(4);
        expect(
          ciEvents.filter((event) => event.type === 'ci-running'),
        ).toHaveLength(4);
        expect(
          ciEvents.filter((event) => event.type === 'ci-passed'),
        ).toHaveLength(4);
        expect(
          ciEvents.every(
            (event) =>
              event.details.providerId === 'local-docker' &&
              event.details.providerConfigurationDigest === 'a'.repeat(64),
          ),
        ).toBe(true);
        expect(
          ciEvents.some(
            (event) =>
              event.runId ===
              schedule.runs.find((run) => run.group === 'A')?.runId,
          ),
        ).toBe(false);
        expect(
          events.filter((event) => event.type === 'artifact-frozen'),
        ).toHaveLength(3);
        expect(
          events.filter((event) => event.type === 'staging-passed'),
        ).toHaveLength(3);
        const artifacts = events.filter(
          (event) => event.type === 'artifact-frozen',
        );
        for (const event of artifacts) {
          const name = event.details.name;
          if (typeof name !== 'string')
            throw new Error('Frozen artifact name is missing');
          const artifact = JSON.parse(
            await readFile(
              join(ledger.root, 'experiment-control', 'artifacts', name),
              'utf8',
            ),
          ) as {
            candidateDigest?: string;
            runId?: string;
            provenance?: {
              staging?: { status?: string } | null;
              developmentCi?: {
                status?: string;
                providerId?: string;
                configurationDigest?: string;
              };
            };
          };
          expect(artifact.candidateDigest).toBe(candidate.digest);
          expect(artifact.provenance?.staging?.status).toBe('passed');
          const artifactRun = schedule.runs.find(
            (run) => run.runId === artifact.runId,
          );
          if (artifactRun?.group === 'A') {
            expect(artifact.provenance?.developmentCi).toEqual({
              status: 'not-applicable',
            });
          } else {
            expect(artifact.provenance?.developmentCi).toEqual({
              providerId: 'local-docker',
              configurationDigest: 'a'.repeat(64),
              pipelineVersion: 'm3-ci-v1',
            });
          }
        }
      } finally {
        reader.close();
      }
      controller.close();
    } finally {
      try {
        controller.close();
      } catch {
        // The assertion failure should remain primary.
      }
      ledger.close();
    }
  });

  it('reconciles a persisted in-flight CI request after controller restart', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'aidlc-m3-recovery-'));
    roots.push(parent);
    const ledger = await Ledger.open(join(parent, 'ledger'));
    const brief = 'synthetic CI recovery';
    const briefDigest = createHash('sha256').update(brief).digest('hex');
    const manifest = parseExperimentManifest({
      version: 1,
      studyId: 'm3-ci-recovery',
      seed: 'recovery-seed',
      repetitions: 1,
      groups: ['A', 'B', 'C'],
      developmentCi: {
        provider: 'local-docker',
        pipelineVersion: 'm3-ci-v1',
        configurationDigest: 'a'.repeat(64),
      },
      tasks: [
        {
          taskId: 'recovery-task',
          difficulty: 'synthetic',
          starterRevision: 'a'.repeat(40),
          briefDigest,
        },
      ],
      limits: {
        wallClockMs: 60_000,
        usage: { metric: 'tokens', maximum: 100, enforcement: 'manual' },
      },
    });
    const schedule = createExperimentSchedule(manifest);
    const run = schedule.runs.find((entry) => entry.group === 'B');
    if (!run) throw new Error('Missing Group B recovery fixture');
    const directory = join(parent, 'candidate');
    await mkdir(directory);
    await writeFile(join(directory, 'index.js'), 'process.exit(0);\n');
    const candidate = await snapshotCandidate(directory);
    const store = ExperimentStore.open(ledger.nativeRoot);
    store.initialize(manifest, schedule);
    store.saveCandidateCheckpoint(run.runId, 1, candidate);
    await store.append({ runId: run.runId, type: 'run-started' });
    const requestId = randomUUID();
    await store.append({
      runId: run.runId,
      type: 'ci-requested',
      details: {
        requestId,
        sequence: 1,
        taskId: run.taskId,
        parentSha: run.starterRevision,
        candidateDigest: candidate.digest,
      },
    });
    let reconciliations = 0;
    const broker: DevelopmentCiBroker = {
      ready: true,
      async execute(request) {
        reconciliations += 1;
        return {
          status: 'passed',
          candidateSha: 'f'.repeat(40),
          candidateDigest: request.snapshot.digest,
          attempt: request.attempt,
          pipelineVersion: request.pipelineVersion,
          remoteAttempt: 1,
          workflowRunId: 33,
          workflowRevision: '1'.repeat(40),
          queuedMs: 2,
          executionMs: 4,
          message: 'reconciled existing CI result',
        };
      },
    };
    const provider = {
      id: 'recovery-fixture',
      dispatchEnabled: true,
      runTimeoutMs: manifest.limits.wallClockMs,
      async recoverInterruptedRuns() {},
    };
    const controller = Reflect.construct(ExperimentController, [
      manifest,
      schedule,
      store,
      provider,
      () => new Date().toISOString(),
      manifest.developmentCi.configurationDigest,
      new DevelopmentCiService(store, broker),
    ]) as ExperimentController;
    try {
      await (controller as unknown as { recover(): Promise<void> }).recover();
      expect(reconciliations).toBe(1);
      const events = await store.replay();
      expect(
        events.some(
          (event) =>
            event.type === 'ci-passed' && event.details.requestId === requestId,
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === 'run-unrecoverable-failure' &&
            event.runId === run.runId,
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === 'run-submitted' && event.runId === run.runId,
        ),
      ).toBe(false);
    } finally {
      controller.close();
      ledger.close();
    }
  });

  it('records failed final CI and never marks that candidate submitted', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'aidlc-m3-ci-failure-'));
    roots.push(parent);
    const ledger = await Ledger.open(join(parent, 'ledger'));
    const brief = 'synthetic failed CI task';
    const briefDigest = createHash('sha256').update(brief).digest('hex');
    const manifest = parseExperimentManifest({
      version: 1,
      studyId: 'm3-ci-failure',
      seed: 'failure-seed',
      repetitions: 1,
      groups: ['A', 'B', 'C'],
      developmentCi: {
        provider: 'local-docker',
        pipelineVersion: 'm3-ci-v1',
        configurationDigest: 'a'.repeat(64),
      },
      tasks: [
        {
          taskId: 'failure-task',
          difficulty: 'synthetic',
          starterRevision: 'a'.repeat(40),
          briefDigest,
        },
      ],
      limits: {
        wallClockMs: 60_000,
        usage: { metric: 'tokens', maximum: 100, enforcement: 'manual' },
      },
    });
    const schedule = createExperimentSchedule(manifest);
    const run = schedule.runs.find((entry) => entry.group === 'B');
    if (!run) throw new Error('Missing Group B failure fixture');
    const candidateRoot = join(parent, 'candidate');
    await mkdir(candidateRoot);
    await writeFile(join(candidateRoot, 'index.js'), 'process.exit(0);\n');
    const candidate = await snapshotCandidate(candidateRoot);
    const store = ExperimentStore.open(ledger.nativeRoot);
    store.initialize(manifest, schedule);
    const broker: DevelopmentCiBroker = {
      ready: true,
      async execute(request) {
        return {
          status: 'failed',
          candidateSha: 'f'.repeat(40),
          candidateDigest: request.snapshot.digest,
          attempt: request.attempt,
          pipelineVersion: request.pipelineVersion,
          remoteAttempt: 1,
          workflowRunId: 44,
          workflowRevision: '1'.repeat(40),
          queuedMs: 5,
          executionMs: 10,
          message: 'synthetic lint check failed',
        };
      },
    };
    const session = issueWorkerSession('failure-workspace', 'failure-session');
    const provider = {
      id: 'failure-fixture',
      dispatchEnabled: true,
      runTimeoutMs: manifest.limits.wallClockMs,
      async provision() {
        return issueWorkspaceHandle('failure-fixture', 'failure-workspace');
      },
      async launch() {
        return session;
      },
      async collect() {
        const now = new Date().toISOString();
        return {
          startedAt: now,
          finishedAt: now,
          elapsedMs: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          usage: null,
        } satisfies WorkerExecutionResult;
      },
      async snapshotCandidate() {
        return candidate;
      },
      async stop() {},
      async recoverInterruptedRuns() {},
      async release() {},
    };
    const controller = Reflect.construct(ExperimentController, [
      manifest,
      schedule,
      store,
      provider,
      () => new Date().toISOString(),
      manifest.developmentCi.configurationDigest,
      new DevelopmentCiService(store, broker),
    ]) as ExperimentController;
    try {
      const result = await controller.run(run, {
        taskId: run.taskId,
        briefDigest,
        brief,
        files: [],
      });
      expect(result.outcome).toBe('run-failed');
      expect(result.error).toContain('synthetic lint check failed');
      const events = await store.replay();
      expect(
        events.some(
          (event) => event.runId === run.runId && event.type === 'ci-failed',
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.runId === run.runId && event.type === 'artifact-frozen',
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.runId === run.runId && event.type === 'run-submitted',
        ),
      ).toBe(false);
    } finally {
      controller.close();
      ledger.close();
    }
  });
});
