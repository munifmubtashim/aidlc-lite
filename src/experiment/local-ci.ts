import {
  CI_PIPELINE_VERSION,
  type DevelopmentCiBroker,
} from './ci-contract.js';
import type { CiExecutionRequest, CiExecutionResult } from './ci-contract.js';
import type { LocalCiRunResult } from './docker-provider.js';

export interface LocalCiExecutor {
  readonly dispatchEnabled: boolean;
  readonly localCiReady: boolean;
  readonly localCiConfigurationDigest: string;
  executeLocalCi(
    runId: string,
    snapshot: CiExecutionRequest['snapshot'],
    timeoutMs: number,
  ): Promise<LocalCiRunResult>;
}

/** Local broker reuses the controller's CI lifecycle; it has no remote credentials. */
export class LocalDockerCiBroker implements DevelopmentCiBroker {
  constructor(private readonly provider: LocalCiExecutor) {}

  get configurationDigest(): string {
    return this.provider.localCiConfigurationDigest;
  }

  get ready(): boolean {
    return this.provider.dispatchEnabled && this.provider.localCiReady;
  }

  async execute(
    request: CiExecutionRequest,
    onState?: Parameters<DevelopmentCiBroker['execute']>[1],
  ): Promise<CiExecutionResult> {
    if (!this.ready) throw new Error('Local Docker CI is not verified');
    await onState?.({
      status: 'running',
      workflowRunId: null,
      workflowRevision: null,
      queuedMs: null,
    });
    const result = await this.provider.executeLocalCi(
      request.runId,
      request.snapshot,
      request.timeoutMs,
    );
    return Object.freeze({
      status: result.status,
      candidateSha: null,
      candidateDigest: request.snapshot.digest,
      attempt: request.attempt,
      pipelineVersion: CI_PIPELINE_VERSION,
      remoteAttempt: null,
      workflowRunId: null,
      workflowRevision: null,
      runnerName: null,
      queuedMs: null,
      executionMs: result.elapsedMs,
      cleanupSucceeded: result.cleanupSucceeded,
      message: result.message,
    });
  }
}
