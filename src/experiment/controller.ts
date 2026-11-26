import { assessUsage, elapsedLimitReached } from './limits.js';
import { instructionsForGroup } from './instructions.js';
import {
  parseExperimentManifest,
  type ExperimentManifest,
} from './manifest.js';
import {
  validateExperimentSchedule,
  type ExperimentSchedule,
  type ScheduledRun,
} from './schedule.js';
import { ExperimentStore, type RunLifecycleType } from './store.js';
import { DockerIsolationProvider } from './docker-provider.js';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { DevelopmentCiService } from './ci-service.js';
import type { DevelopmentCiBroker } from './ci-contract.js';
import { GitHubActionsBroker } from './github-actions.js';
import { LocalDockerCiBroker } from './local-ci.js';
import { developmentCiConfigDigest } from './manifest.js';
import type { StagingResult } from './staging.js';
import {
  workerDispatchInstructions,
  workspaceRequestForRun,
  requireVerifiedIsolation,
  type IsolatedWorkspace,
  type WorkerExecutionResult,
  type WorkerSession,
  type WorkerTaskInput,
} from './workspace.js';
import type { NativeHandle } from '../native-fs.js';

const FINAL_EVENTS = new Set<RunLifecycleType>([
  'run-submitted',
  'run-failed',
  'run-timed-out',
  'usage-exhausted',
  'run-rejected',
  'run-unrecoverable-failure',
  'run-stopped',
]);

export type GroupCApprovalGate = (
  handoff: (approvalDigest: string) => Promise<WorkerSession>,
) => Promise<WorkerSession>;

export type GroupCReleaseApprovalGate = (
  handoff: (approvalDigest: string) => Promise<string>,
) => Promise<string>;

export interface ExperimentRunResult {
  readonly runId: string;
  readonly outcome: RunLifecycleType;
  readonly execution?: WorkerExecutionResult;
  readonly error?: string;
}

/** Treatment-neutral coordinator. It never imports or invokes the Group C engine. */
export class ExperimentController {
  private readonly seenRunIds = new Set<string>();
  private readonly activeRuns = new Set<string>();
  private readonly activeSessions = new Map<string, WorkerSession>();
  private readonly stopReasons = new Map<string, string>();
  private closed = false;

  private constructor(
    private readonly manifest: ExperimentManifest,
    private readonly schedule: ExperimentSchedule,
    private readonly store: ExperimentStore,
    private readonly provider: DockerIsolationProvider,
    private readonly wallClock: () => string,
    private readonly ciConfigurationDigest: string,
    private readonly ciService?: DevelopmentCiService,
  ) {}

  static async open(
    ledgerRoot: NativeHandle,
    manifestInput: unknown,
    scheduleInput: unknown,
    provider: DockerIsolationProvider,
    clocks: {
      readonly wallClock?: () => string;
      readonly ciBroker?: DevelopmentCiBroker;
    } = {},
  ): Promise<ExperimentController> {
    const manifest = parseExperimentManifest(manifestInput);
    const schedule = validateExperimentSchedule(manifest, scheduleInput);
    if (provider.runTimeoutMs !== manifest.limits.wallClockMs) {
      throw new Error(
        'Isolation provider timeout must equal the common manifest limit',
      );
    }
    if (
      !(provider instanceof DockerIsolationProvider) ||
      !provider.dispatchEnabled
    ) {
      throw new Error(
        'No runtime-verified Docker isolation provider is configured',
      );
    }
    if (
      manifest.developmentCi.provider === 'local-docker' &&
      !clocks.ciBroker
    ) {
      await provider.verifyLocalCiRuntime();
    }
    const store = ExperimentStore.open(ledgerRoot);
    try {
      store.initialize(manifest, schedule);
      const wallClock = clocks.wallClock ?? (() => new Date().toISOString());
      const ciProviderId = manifest.developmentCi.provider;
      const ciBroker =
        clocks.ciBroker ??
        (ciProviderId === 'local-docker'
          ? new LocalDockerCiBroker(provider)
          : GitHubActionsBroker.fromEnvironment());
      const ciConfigurationDigest = developmentCiConfigDigest(
        manifest.developmentCi,
      );
      if (
        !clocks.ciBroker &&
        ciBroker &&
        ciBroker.configurationDigest !== ciConfigurationDigest
      ) {
        throw new Error(
          'Selected CI provider configuration does not match the immutable study manifest',
        );
      }
      const ciService = ciBroker
        ? new DevelopmentCiService(
            store,
            ciBroker,
            () => Date.parse(wallClock()),
            () => performance.now(),
            ciProviderId,
            ciConfigurationDigest,
          )
        : undefined;
      const controller = new ExperimentController(
        manifest,
        schedule,
        store,
        provider,
        wallClock,
        ciConfigurationDigest,
        ciService,
      );
      await controller.recover();
      return controller;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.activeRuns.size > 0) {
      throw new Error(
        'Cannot close experiment controller while runs are active',
      );
    }
    this.store.close();
    this.closed = true;
  }

  async run(
    scheduledRun: ScheduledRun,
    task: WorkerTaskInput,
    groupCApproval?: GroupCApprovalGate,
    groupCReleaseApproval?: GroupCReleaseApprovalGate,
  ): Promise<ExperimentRunResult> {
    this.ensureOpen();
    const run = this.requireScheduledRun(scheduledRun);
    if (this.seenRunIds.has(run.runId)) {
      throw new Error('Scheduled attempts are immutable and cannot be rerun');
    }
    this.seenRunIds.add(run.runId);
    this.activeRuns.add(run.runId);
    try {
      return await this.executeRun(
        run,
        task,
        groupCApproval,
        groupCReleaseApproval,
      );
    } finally {
      this.activeRuns.delete(run.runId);
    }
  }

  private async executeRun(
    run: ScheduledRun,
    task: WorkerTaskInput,
    groupCApproval?: GroupCApprovalGate,
    groupCReleaseApproval?: GroupCReleaseApprovalGate,
  ): Promise<ExperimentRunResult> {
    const startedAt = this.wallClock();
    const startedMonotonic = performance.now();
    const remainingBudgetMs = (): number =>
      Math.max(
        0,
        Math.floor(
          this.manifest.limits.wallClockMs -
            (performance.now() - startedMonotonic),
        ),
      );
    await this.store.append({
      runId: run.runId,
      type: 'run-started',
      details: {
        studyId: this.schedule.studyId,
        taskId: run.taskId,
        repetition: run.repetition,
        group: run.group,
        groupOrder: run.groupOrder,
        manifestDigest: this.schedule.manifestDigest,
        scheduleDigest: this.schedule.digest,
        startedAt,
        providerId: this.provider.id,
        developmentCiProvider: this.manifest.developmentCi.provider,
        developmentCiConfigurationDigest: this.ciConfigurationDigest,
        developmentCiAssigned: run.group !== 'A',
      },
    });

    let workspace: IsolatedWorkspace | undefined;
    let execution: WorkerExecutionResult | undefined;
    let outcome: RunLifecycleType;
    let errorMessage: string | undefined;
    let approvalDigest: string | undefined;
    let handoffCalled = false;
    let gateAttempted = false;
    let rejected = false;
    try {
      requireVerifiedIsolation(this.provider);
      if (run.group === 'C' && !groupCApproval) {
        rejected = true;
        throw new Error('Group C dispatch requires current inception approval');
      }
      if (run.group !== 'C' && groupCApproval) {
        rejected = true;
        throw new Error('Groups A and B cannot use the Group C approval gate');
      }
      if (run.group !== 'C' && groupCReleaseApproval) {
        rejected = true;
        throw new Error('Groups A and B cannot use the Group C release gate');
      }
      if (run.group !== 'A' && !this.ciService?.ready) {
        rejected = true;
        throw new Error(
          'Group B/C dispatch is disabled until authenticated development CI is ready',
        );
      }
      workspace = await this.provider.provision(workspaceRequestForRun(run));
      const request = {
        task,
        instructions: workerDispatchInstructions(
          instructionsForGroup(run.group),
        ),
      };
      const launch = async (digest?: string): Promise<WorkerSession> => {
        handoffCalled = true;
        approvalDigest = digest;
        return this.provider.launch(workspace!, request);
      };
      let session: WorkerSession;
      if (run.group === 'C') {
        gateAttempted = true;
        session = await groupCApproval!((digest) => launch(digest));
      } else {
        session = await launch();
      }
      this.activeSessions.set(run.runId, session);
      execution = await this.provider.collect(
        session,
        run.group === 'A'
          ? undefined
          : {
              onCiRequest: (request, candidate) =>
                this.ciService!.check({
                  runId: run.runId,
                  taskId: run.taskId,
                  parentSha: run.starterRevision,
                  timeoutMs: remainingBudgetMs(),
                  request,
                  candidate,
                }),
            },
      );
      this.activeSessions.delete(run.runId);
      let timedOut = execution.timedOut;
      const usage = execution.usage
        ? assessUsage(this.manifest, execution.usage)
        : null;
      let finalCi:
        Awaited<ReturnType<DevelopmentCiService['check']>> | undefined;
      let snapshot;
      let stagingResult: StagingResult | undefined;
      let stagingSkippedReason: string | undefined;
      let releaseApprovalDigest: string | undefined;
      if (workspace) {
        snapshot = await this.provider.snapshotCandidate(workspace);
        if (run.group !== 'A' && !timedOut) {
          finalCi = await this.ciService!.check({
            runId: run.runId,
            taskId: run.taskId,
            parentSha: run.starterRevision,
            timeoutMs: remainingBudgetMs(),
            request: { version: 1, requestId: randomUUID(), sequence: 257 },
            candidate: snapshot,
          });
        }
        const taskDefinition = this.manifest.tasks.find(
          (item) => item.taskId === run.taskId,
        );
        if (!taskDefinition) {
          throw new Error('Scheduled task is not in the manifest');
        }
        if (!taskDefinition.staging) {
          stagingSkippedReason = 'not-applicable';
          await this.store.append({
            runId: run.runId,
            type: 'staging-not-applicable',
            details: { taskId: run.taskId, candidateDigest: snapshot.digest },
          });
        } else if (timedOut) {
          stagingSkippedReason = 'run-timed-out';
        } else if (run.group !== 'A' && finalCi?.status !== 'passed') {
          stagingSkippedReason = 'final-ci-did-not-pass';
        } else {
          const executeStaging = async (
            digest?: string,
          ): Promise<StagingResult> => {
            releaseApprovalDigest = digest;
            const result = await this.provider.stageCandidate(
              run.runId,
              snapshot!,
              taskDefinition.staging!,
              remainingBudgetMs(),
            );
            stagingResult = result;
            await this.store.append({
              runId: run.runId,
              type:
                result.status === 'passed'
                  ? 'staging-passed'
                  : 'staging-failed',
              details: {
                candidateDigest: result.candidateDigest,
                imageTag: result.imageTag,
                startedAt: result.startedAt,
                finishedAt: result.finishedAt,
                elapsedMs: result.elapsedMs,
                smokeExitCode: result.smokeExitCode,
                cleanupSucceeded: result.cleanupSucceeded,
                approvalDigest: digest ?? null,
                message: result.message,
              },
            });
            return result;
          };
          if (run.group === 'C') {
            if (!groupCReleaseApproval) {
              rejected = true;
              throw new Error(
                'Group C final staging requires current release approval',
              );
            }
            releaseApprovalDigest = await groupCReleaseApproval(
              async (digest) => digest,
            );
            stagingResult = await executeStaging(releaseApprovalDigest);
          } else {
            stagingResult = await executeStaging();
          }
        }
        if (stagingSkippedReason && taskDefinition.staging) {
          await this.store.append({
            runId: run.runId,
            type: 'staging-not-run',
            details: {
              taskId: run.taskId,
              candidateDigest: snapshot.digest,
              reason: stagingSkippedReason,
            },
          });
        }
        const frozen = this.store.freezeCandidate(run.runId, snapshot, {
          group: run.group,
          taskId: run.taskId,
          starterRevision: run.starterRevision,
          developmentCi:
            run.group === 'A'
              ? { status: 'not-applicable' }
              : {
                  providerId: this.manifest.developmentCi.provider,
                  configurationDigest: this.ciConfigurationDigest,
                  pipelineVersion: this.manifest.developmentCi.pipelineVersion,
                },
          finalCi: finalCi ?? null,
          staging: stagingResult ?? null,
          stagingSkippedReason: stagingSkippedReason ?? null,
        });
        await this.store.append({
          runId: run.runId,
          type: 'artifact-frozen',
          details: {
            name: frozen.name,
            digest: frozen.digest,
            bytes: frozen.bytes,
          },
        });
      }
      timedOut ||= elapsedLimitReached(
        0,
        performance.now() - startedMonotonic,
        this.manifest,
      );
      if (timedOut) outcome = 'run-timed-out';
      else if (usage?.exhausted) outcome = 'usage-exhausted';
      else if (this.stopReasons.has(run.runId)) outcome = 'run-stopped';
      else if (finalCi && finalCi.status !== 'passed') {
        outcome = 'run-failed';
        errorMessage = `Final development CI ${finalCi.status}: ${finalCi.message}`;
      } else if (stagingResult?.status === 'failed') {
        outcome = 'run-failed';
        errorMessage = `Final staging failed: ${stagingResult.message}`;
      } else if (execution.exitCode === 0 && execution.signal === null)
        outcome = 'run-submitted';
      else outcome = 'run-failed';
      await this.store.append({
        runId: run.runId,
        type: outcome,
        details: {
          startedAt: execution.startedAt,
          finishedAt: execution.finishedAt,
          elapsedMs: execution.elapsedMs,
          exitCode: execution.exitCode,
          signal: execution.signal,
          timedOut,
          usage,
          outputBytes:
            Buffer.byteLength(execution.stdout) +
            Buffer.byteLength(execution.stderr),
          approvalDigest: approvalDigest ?? null,
          stopReason: this.stopReasons.get(run.runId) ?? null,
          runElapsedMs: Math.max(0, performance.now() - startedMonotonic),
          finalCandidateDigest: snapshot?.digest ?? null,
          releaseApprovalDigest: releaseApprovalDigest ?? null,
          staging: stagingResult
            ? {
                status: stagingResult.status,
                elapsedMs: stagingResult.elapsedMs,
                cleanupSucceeded: stagingResult.cleanupSucceeded,
              }
            : null,
        },
      });
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      outcome =
        rejected ||
        (gateAttempted && !handoffCalled) ||
        !this.provider.dispatchEnabled
          ? 'run-rejected'
          : 'run-failed';
      this.activeSessions.delete(run.runId);
      await this.store.append({
        runId: run.runId,
        type: outcome,
        details: {
          error: errorMessage,
          approvalDigest: approvalDigest ?? null,
        },
      });
    } finally {
      if (workspace) {
        try {
          await this.provider.release(workspace);
        } catch (error) {
          errorMessage = error instanceof Error ? error.message : String(error);
          outcome = 'run-unrecoverable-failure';
          await this.store.append({
            runId: run.runId,
            type: outcome,
            details: { phase: 'provider-cleanup', error: errorMessage },
          });
        }
      }
    }
    if (outcome !== 'run-stopped') {
      await this.store.append({
        runId: run.runId,
        type: 'run-stopped',
        details: {
          stoppedAt: execution?.finishedAt ?? this.wallClock(),
          reason: this.stopReasons.get(run.runId) ?? outcome,
          runElapsedMs: Math.max(0, performance.now() - startedMonotonic),
        },
      });
    }
    this.stopReasons.delete(run.runId);
    return Object.freeze({
      runId: run.runId,
      outcome,
      ...(execution ? { execution } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    });
  }

  async stop(runId: string, reason: string): Promise<void> {
    this.ensureOpen();
    const session = this.activeSessions.get(runId);
    if (!session) throw new Error('Run has no active worker to stop');
    const normalized = reason.trim();
    if (!normalized) throw new Error('A researcher stop reason is required');
    this.stopReasons.set(runId, normalized);
    try {
      await this.provider.stop(session);
    } catch (error) {
      this.stopReasons.delete(runId);
      throw error;
    }
  }

  private async recover(): Promise<void> {
    const events = await this.store.replay();
    const active = new Set<string>();
    const pendingCi = new Map<string, (typeof events)[number]>();
    for (const event of events) {
      this.seenRunIds.add(event.runId);
      if (event.type === 'run-started') active.add(event.runId);
      if (FINAL_EVENTS.has(event.type)) active.delete(event.runId);
      const requestId = event.details.requestId;
      if (typeof requestId === 'string') {
        const key = `${event.runId}:${requestId}`;
        if (event.type === 'ci-requested') pendingCi.set(key, event);
        else if (
          [
            'ci-passed',
            'ci-failed',
            'ci-cancelled',
            'ci-timed-out',
            'ci-unavailable',
          ].includes(event.type)
        )
          pendingCi.delete(key);
      }
    }
    for (const request of pendingCi.values()) {
      const { taskId, parentSha, sequence, candidateDigest, requestId } =
        request.details;
      if (
        typeof taskId !== 'string' ||
        typeof parentSha !== 'string' ||
        !/^[a-f0-9]{40}$/u.test(parentSha) ||
        typeof sequence !== 'number' ||
        !Number.isSafeInteger(sequence) ||
        sequence < 1 ||
        sequence > 257 ||
        typeof candidateDigest !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(candidateDigest) ||
        typeof requestId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
          requestId,
        )
      ) {
        await this.store.append({
          runId: request.runId,
          type: 'ci-unavailable',
          details: {
            requestId: String(requestId ?? ''),
            reason: 'invalid-persisted-request',
          },
        });
        continue;
      }
      const snapshot = this.store.readCandidateCheckpoint(
        request.runId,
        sequence,
        candidateDigest,
      );
      if (!snapshot || !this.ciService) {
        await this.store.append({
          runId: request.runId,
          type: 'ci-unavailable',
          details: {
            requestId,
            sequence,
            candidateDigest,
            reason: snapshot
              ? 'authenticated-broker-unavailable'
              : 'candidate-checkpoint-missing',
          },
        });
        continue;
      }
      await this.ciService.check({
        runId: request.runId,
        taskId,
        parentSha,
        timeoutMs: Math.min(this.manifest.limits.wallClockMs, 60_000),
        request: { version: 1, requestId, sequence },
        candidate: snapshot,
      });
    }
    if (active.size === 0) return;
    const runIds = [...active];
    await this.provider.recoverInterruptedRuns(runIds);
    for (const runId of runIds) {
      await this.store.append({
        runId,
        type: 'run-unrecoverable-failure',
        details: {
          recoveredAt: this.wallClock(),
          reason:
            'Controller restarted while the attempt had no terminal event',
        },
      });
      await this.store.append({
        runId,
        type: 'run-stopped',
        details: {
          stoppedAt: this.wallClock(),
          reason: 'unrecoverable-interruption',
        },
      });
    }
  }

  private requireScheduledRun(candidate: ScheduledRun): ScheduledRun {
    const stored = this.schedule.runs.find(
      (run) => run.runId === candidate.runId,
    );
    if (!stored || JSON.stringify(stored) !== JSON.stringify(candidate)) {
      throw new Error('Run does not match the validated experiment schedule');
    }
    return stored;
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('Experiment controller is closed');
  }
}
