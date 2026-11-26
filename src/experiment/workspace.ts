import type { GroupInstructions } from './instructions.js';
import type { ScheduledRun } from './schedule.js';
import type { UsageObservation } from './limits.js';
import type {
  CandidateSnapshot,
  CiFeedback,
  WorkerCiRequest,
} from './ci-contract.js';

export interface WorkspaceRequest {
  readonly scheduledRunId: string;
  readonly taskId: string;
  readonly starterRevision: string;
  readonly briefDigest: string;
}

/** Build the same workspace provisioning request shape for every treatment. */
export function workspaceRequestForRun(run: ScheduledRun): WorkspaceRequest {
  return Object.freeze({
    scheduledRunId: run.runId,
    taskId: run.taskId,
    starterRevision: run.starterRevision,
    briefDigest: run.briefDigest,
  });
}

const workspaceBrand: unique symbol = Symbol('isolated-workspace-handle');

/** Opaque to callers; an isolation provider owns its actual workspace handle. */
export interface IsolatedWorkspace {
  readonly [workspaceBrand]: true;
  readonly id: string;
  readonly providerId: string;
}

/** Internal provider constructor; handles are also checked against its map. */
export function issueWorkspaceHandle(
  providerId: string,
  id: string,
): IsolatedWorkspace {
  return Object.freeze({
    [workspaceBrand]: true as const,
    providerId,
    id,
  });
}

export interface WorkerIsolationProvider {
  readonly id: string;
  readonly dispatchEnabled: boolean;
  readonly runTimeoutMs: number;
  provision(request: WorkspaceRequest): Promise<IsolatedWorkspace>;
  launch(
    workspace: IsolatedWorkspace,
    request: WorkerDispatchRequest,
  ): Promise<WorkerSession>;
  collect(
    session: WorkerSession,
    options?: WorkerCollectOptions,
  ): Promise<WorkerExecutionResult>;
  snapshotCandidate(workspace: IsolatedWorkspace): Promise<CandidateSnapshot>;
  stop(session: WorkerSession): Promise<void>;
  recoverInterruptedRuns(runIds: readonly string[]): Promise<void>;
  release(workspace: IsolatedWorkspace): Promise<void>;
}

export interface WorkerCollectOptions {
  readonly onCiRequest: (
    request: WorkerCiRequest,
    candidate: CandidateSnapshot,
  ) => Promise<CiFeedback>;
}

export interface WorkerTaskFile {
  readonly path: string;
  readonly contentBase64: string;
}

export interface WorkerTaskInput {
  readonly taskId: string;
  readonly briefDigest: string;
  readonly brief: string;
  readonly files: readonly WorkerTaskFile[];
}

export interface WorkerDispatchRequest {
  readonly task: WorkerTaskInput;
  readonly instructions: WorkerDispatchInstructions;
}

const workerSessionBrand: unique symbol = Symbol('worker-session-handle');
export interface WorkerSession {
  readonly [workerSessionBrand]: true;
  readonly id: string;
  readonly workspaceId: string;
}

/** Internal provider constructor; session IDs are validated against live runs. */
export function issueWorkerSession(
  workspaceId: string,
  id: string,
): WorkerSession {
  return Object.freeze({
    [workerSessionBrand]: true as const,
    workspaceId,
    id,
  });
}

export interface WorkerExecutionResult {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly elapsedMs: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly usage: UsageObservation | null;
}

const workerDispatchBrand: unique symbol = Symbol('worker-dispatch-payload');

/**
 * Minimal treatment payload crossing into a worker provider. Group and engine
 * identifiers stay in the researcher controller; CI treatment assignment is
 * the only shared-provider setting that differs by treatment in M2. Actual CI
 * execution and feedback are introduced in M3.
 */
export type WorkerDispatchInstructions = Pick<
  GroupInstructions,
  'content' | 'developmentCiAssigned'
> & { readonly [workerDispatchBrand]: true };

export function workerDispatchInstructions(
  instructions: GroupInstructions,
): WorkerDispatchInstructions {
  return Object.freeze({
    [workerDispatchBrand]: true as const,
    content: instructions.content,
    developmentCiAssigned: instructions.developmentCiAssigned,
  });
}

/** Default provider until a host isolation boundary is approved and verified. */
export const disabledIsolationProvider: WorkerIsolationProvider = Object.freeze(
  {
    id: 'unconfigured',
    dispatchEnabled: false,
    runTimeoutMs: 0,
    async provision(): Promise<IsolatedWorkspace> {
      throw new Error(
        'Worker dispatch is disabled: no approved isolation provider is configured',
      );
    },
    async launch(): Promise<WorkerSession> {
      throw new Error(
        'Worker dispatch is disabled: no approved isolation provider is configured',
      );
    },
    async collect(): Promise<WorkerExecutionResult> {
      throw new Error(
        'Worker dispatch is disabled: no approved isolation provider is configured',
      );
    },
    async snapshotCandidate(): Promise<CandidateSnapshot> {
      throw new Error(
        'Worker dispatch is disabled: no approved isolation provider is configured',
      );
    },
    async stop(): Promise<void> {
      throw new Error(
        'Worker dispatch is disabled: no approved isolation provider is configured',
      );
    },
    async recoverInterruptedRuns(): Promise<void> {
      throw new Error(
        'Worker dispatch is disabled: no approved isolation provider is configured',
      );
    },
    async release(): Promise<void> {
      throw new Error(
        'Worker dispatch is disabled: no approved isolation provider is configured',
      );
    },
  },
);

export function requireVerifiedIsolation(
  provider: WorkerIsolationProvider,
): void {
  if (!provider.dispatchEnabled) {
    throw new Error(
      'Worker dispatch is disabled: no approved isolation provider is configured',
    );
  }
}
