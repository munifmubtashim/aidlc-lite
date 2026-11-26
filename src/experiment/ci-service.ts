import {
  CiExecutionResultSchema,
  CI_PIPELINE_VERSION,
  CiFeedbackSchema,
  type CandidateSnapshot,
  type CiExecutionRequest,
  type CiExecutionResult,
  type CiFeedback,
  type DevelopmentCiBroker,
  type WorkerCiRequest,
} from './ci-contract.js';
import type { RunLifecycleType, ExperimentStore } from './store.js';
import { performance } from 'node:perf_hooks';

function cleanMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : 'CI request failed';
  return text.replace(/[\r\n\0]/gu, ' ').slice(0, 300);
}

export class DevelopmentCiService {
  constructor(
    private readonly store: ExperimentStore,
    private readonly broker: DevelopmentCiBroker,
    private readonly now: () => number = Date.now,
    private readonly monotonicNow: () => number = () => performance.now(),
    private readonly providerId:
      'local-docker' | 'github-actions' = 'local-docker',
    private readonly providerConfigurationDigest: string = '0'.repeat(64),
  ) {}

  get ready(): boolean {
    return this.broker.ready;
  }

  async check(
    input: Omit<
      CiExecutionRequest,
      'snapshot' | 'sequence' | 'attempt' | 'pipelineVersion'
    > & {
      readonly request: WorkerCiRequest;
      readonly candidate: CandidateSnapshot;
      readonly timeoutMs: number;
    },
  ): Promise<CiFeedback> {
    const { request, candidate } = input;
    const startedMonotonic = this.monotonicNow();
    this.store.saveCandidateCheckpoint(
      input.runId,
      request.sequence,
      candidate,
    );
    await this.store.append({
      runId: input.runId,
      type: 'ci-requested',
      details: {
        providerId: this.providerId,
        providerConfigurationDigest: this.providerConfigurationDigest,
        requestId: request.requestId,
        sequence: request.sequence,
        attempt: request.sequence,
        pipelineVersion: CI_PIPELINE_VERSION,
        taskId: input.taskId,
        candidateDigest: candidate.digest,
        parentSha: input.parentSha,
      },
    });

    let result: CiExecutionResult;
    try {
      if (!this.ready)
        throw new Error('Live CI dispatch prerequisites are unavailable');
      if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1) {
        throw new Error('Experiment CI time budget is exhausted');
      }
      const parsed = CiExecutionResultSchema.parse(
        await this.broker.execute(
          {
            runId: input.runId,
            taskId: input.taskId,
            sequence: request.sequence,
            attempt: request.sequence,
            pipelineVersion: CI_PIPELINE_VERSION,
            parentSha: input.parentSha,
            timeoutMs: input.timeoutMs,
            snapshot: candidate,
          },
          async (state) => {
            await this.store.append({
              runId: input.runId,
              type: state.status === 'queued' ? 'ci-queued' : 'ci-running',
              details: {
                providerId: this.providerId,
                providerConfigurationDigest: this.providerConfigurationDigest,
                requestId: request.requestId,
                sequence: request.sequence,
                attempt: request.sequence,
                pipelineVersion: CI_PIPELINE_VERSION,
                candidateDigest: candidate.digest,
                workflowRunId: state.workflowRunId,
                workflowRevision: state.workflowRevision,
                queuedMs: state.queuedMs,
              },
            });
          },
        ),
      );
      result = {
        status: parsed.status,
        candidateSha: parsed.candidateSha,
        candidateDigest: parsed.candidateDigest,
        attempt: parsed.attempt,
        pipelineVersion: parsed.pipelineVersion,
        remoteAttempt: parsed.remoteAttempt,
        workflowRunId: parsed.workflowRunId,
        workflowRevision: parsed.workflowRevision,
        runnerName: parsed.runnerName ?? null,
        ...(parsed.checkUrl ? { checkUrl: parsed.checkUrl } : {}),
        queuedMs: parsed.queuedMs,
        executionMs: parsed.executionMs,
        ...(parsed.cleanupSucceeded === undefined
          ? {}
          : { cleanupSucceeded: parsed.cleanupSucceeded }),
        message: parsed.message,
      };
      if (
        result.candidateDigest !== candidate.digest ||
        result.attempt !== request.sequence ||
        result.pipelineVersion !== CI_PIPELINE_VERSION
      ) {
        throw new Error('CI result identity does not match the request');
      }
    } catch (error) {
      const feedback = CiFeedbackSchema.parse({
        version: 1,
        requestId: request.requestId,
        sequence: request.sequence,
        attempt: request.sequence,
        pipelineVersion: CI_PIPELINE_VERSION,
        status: 'unavailable',
        candidateDigest: candidate.digest,
        message: cleanMessage(error),
        queuedMs: null,
        executionMs: null,
        receivedAt: new Date(this.now()).toISOString(),
      });
      await this.store.append({
        runId: input.runId,
        type: 'ci-unavailable',
        details: {
          providerId: this.providerId,
          providerConfigurationDigest: this.providerConfigurationDigest,
          requestId: request.requestId,
          sequence: request.sequence,
          attempt: request.sequence,
          pipelineVersion: CI_PIPELINE_VERSION,
          candidateDigest: candidate.digest,
          elapsedMs: Math.max(0, this.monotonicNow() - startedMonotonic),
          message: feedback.message,
        },
      });
      this.store.deleteCandidateCheckpoint(
        input.runId,
        request.sequence,
        candidate.digest,
      );
      return feedback;
    }

    const eventType: RunLifecycleType =
      result.status === 'passed'
        ? 'ci-passed'
        : result.status === 'failed'
          ? 'ci-failed'
          : result.status === 'timed-out'
            ? 'ci-timed-out'
            : result.status === 'cancelled'
              ? 'ci-cancelled'
              : 'ci-unavailable';
    await this.store.append({
      runId: input.runId,
      type: eventType,
      details: {
        providerId: this.providerId,
        providerConfigurationDigest: this.providerConfigurationDigest,
        requestId: request.requestId,
        sequence: request.sequence,
        attempt: request.sequence,
        pipelineVersion: CI_PIPELINE_VERSION,
        remoteAttempt: result.remoteAttempt,
        candidateDigest: candidate.digest,
        candidateSha: result.candidateSha,
        workflowRunId: result.workflowRunId,
        workflowRevision: result.workflowRevision,
        runnerName: result.runnerName ?? null,
        status: result.status,
        queuedMs: result.queuedMs,
        executionMs: result.executionMs,
        cleanupSucceeded: result.cleanupSucceeded ?? null,
        elapsedMs: Math.max(0, this.monotonicNow() - startedMonotonic),
        checkUrl: result.checkUrl ?? null,
        message: result.message,
      },
    });
    this.store.deleteCandidateCheckpoint(
      input.runId,
      request.sequence,
      candidate.digest,
    );
    return CiFeedbackSchema.parse({
      version: 1,
      requestId: request.requestId,
      sequence: request.sequence,
      attempt: request.sequence,
      pipelineVersion: CI_PIPELINE_VERSION,
      status: result.status,
      candidateDigest: result.candidateDigest,
      message: result.message,
      ...(result.checkUrl ? { checkUrl: result.checkUrl } : {}),
      queuedMs: result.queuedMs,
      executionMs: result.executionMs,
      receivedAt: new Date(this.now()).toISOString(),
    });
  }
}
