import { createHash } from 'node:crypto';
import {
  CandidateSnapshotSchema,
  type CiExecutionRequest,
  type CiExecutionResult,
  type CiExecutionState,
  type DevelopmentCiBroker,
} from './ci-contract.js';
import { digestCandidateFiles } from './candidate.js';
import { performance } from 'node:perf_hooks';

const API_VERSION = '2022-11-28';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const SHA1 = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const TRUSTED_WORKFLOW_PATH = '.github/workflows/experiment-ci.yml';

export interface GitHubActionsConfig {
  readonly owner: string;
  readonly repository: string;
  readonly workflowId: string;
  readonly defaultBranch: string;
  readonly token: string;
  readonly tokenExpiresAt: string;
  readonly liveAccepted: boolean;
  readonly apiBase?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export type CiFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

interface GitHubError {
  readonly message?: string;
}

interface CommitResponse {
  readonly sha: string;
  readonly tree: { readonly sha: string };
  readonly message: string;
  readonly parents: readonly { readonly sha: string }[];
}

interface WorkflowRun {
  readonly id: number;
  readonly workflow_id: number;
  readonly path: string;
  readonly event: string;
  readonly run_attempt: number;
  readonly display_title: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly created_at: string;
  readonly run_started_at: string | null;
  readonly updated_at: string;
  readonly head_branch: string;
  readonly head_sha: string;
  readonly html_url: string;
}

interface WorkflowRunList {
  readonly workflow_runs: readonly WorkflowRun[];
}

interface WorkflowMetadata {
  readonly id: number;
  readonly path: string;
  readonly state: string;
}

interface GitRef {
  readonly object: { readonly sha: string };
}

interface Attestation {
  readonly schemaVersion: 1;
  readonly requestId: string;
  readonly runId: string;
  readonly sequence: number;
  readonly attempt: number;
  readonly pipelineVersion: string;
  readonly candidateRef: string;
  readonly candidateSha: string;
  readonly candidateDigest: string;
  readonly workflowId: number;
  readonly workflowPath: string;
  readonly workflowRevision: string;
  readonly workflowRunId: number;
  readonly workflowRunAttempt: number;
  readonly candidateConclusion: string;
}

interface CheckRunList {
  readonly check_runs: readonly {
    readonly id: number;
    readonly name: string;
    readonly external_id: string | null;
    readonly head_sha: string;
    readonly status: string;
    readonly conclusion: string | null;
    readonly details_url: string | null;
    readonly app: { readonly slug: string } | null;
    readonly output: { readonly summary: string | null };
  }[];
}

interface WorkflowJobs {
  readonly jobs: readonly {
    readonly conclusion: string | null;
    readonly runner_name?: string | null;
    readonly steps: readonly {
      readonly name: string;
      readonly conclusion: string | null;
    }[];
  }[];
}

function configValid(config: GitHubActionsConfig): boolean {
  const api = config.apiBase ?? 'https://api.github.com';
  return (
    config.liveAccepted === true &&
    /^[A-Za-z0-9_.-]{1,100}$/u.test(config.owner) &&
    /^[A-Za-z0-9_.-]{1,100}$/u.test(config.repository) &&
    /^[A-Za-z0-9_.-]{1,120}$/u.test(config.workflowId) &&
    /^[A-Za-z0-9._/-]{1,200}$/u.test(config.defaultBranch) &&
    !config.defaultBranch.includes('..') &&
    /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s?#]*)?$/u.test(api) &&
    config.token.trim().length >= 20 &&
    Number.isFinite(Date.parse(config.tokenExpiresAt)) &&
    (config.timeoutMs === undefined ||
      (Number.isSafeInteger(config.timeoutMs) && config.timeoutMs >= 1_000)) &&
    (config.pollIntervalMs === undefined ||
      (Number.isSafeInteger(config.pollIntervalMs) &&
        config.pollIntervalMs >= 100))
  );
}

function requestId(
  input: CiExecutionRequest,
  candidateSha: string,
  workflowId: number,
  workflowRevision: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.runId,
        input.sequence,
        input.attempt,
        input.pipelineVersion,
        candidateSha,
        input.snapshot.digest,
        workflowId,
        workflowRevision,
      ]),
    )
    .digest('hex');
}

function refName(input: CiExecutionRequest): string {
  return `aidlc-experiments/${input.runId}/${input.sequence}-${input.snapshot.digest.slice(0, 20)}`;
}

/** GitHub REST broker; the installation token stays in this host-side object. */
export class GitHubActionsBroker implements DevelopmentCiBroker {
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(
    private readonly config: GitHubActionsConfig,
    private readonly fetcher: CiFetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly monotonicNow: () => number = () => performance.now(),
  ) {
    this.apiBase = (config.apiBase ?? 'https://api.github.com').replace(
      /\/$/u,
      '',
    );
    this.timeoutMs = config.timeoutMs ?? 30 * 60_000;
    this.pollIntervalMs = config.pollIntervalMs ?? 2_000;
  }

  get ready(): boolean {
    return (
      configValid(this.config) &&
      Date.parse(this.config.tokenExpiresAt) > this.now() + 30_000
    );
  }

  get configurationDigest(): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          version: 'm3-ci-v1',
          provider: 'github-actions',
          owner: this.config.owner,
          repository: this.config.repository,
          workflowId: this.config.workflowId,
          defaultBranch: this.config.defaultBranch,
          apiBase: this.apiBase,
          timeoutMs: this.timeoutMs,
          pollIntervalMs: this.pollIntervalMs,
        }),
      )
      .digest('hex');
  }

  static fromEnvironment(
    env: NodeJS.ProcessEnv = process.env,
  ): GitHubActionsBroker | null {
    if (env.AIDLC_GITHUB_LIVE_ACCEPTED !== 'true') return null;
    return this.fromConfiguredEnvironment(env);
  }

  /**
   * Acceptance-only construction for the synthetic live probe. The experiment
   * controller never calls this path; production remains gated by the separate
   * AIDLC_GITHUB_LIVE_ACCEPTED marker.
   */
  static fromAcceptanceEnvironment(
    env: NodeJS.ProcessEnv = process.env,
  ): GitHubActionsBroker | null {
    if (
      env.AIDLC_GITHUB_ACCEPTANCE_MODE !== 'true' ||
      env.AIDLC_GITHUB_LIVE_ACCEPTED === 'true'
    ) {
      return null;
    }
    return this.fromConfiguredEnvironment(env);
  }

  async trustedDefaultBranchSha(): Promise<string> {
    if (!this.ready) throw new Error('GitHub CI broker is not ready');
    return (await this.resolveTrustedWorkflow(30_000)).revision;
  }

  private static fromConfiguredEnvironment(
    env: NodeJS.ProcessEnv,
  ): GitHubActionsBroker | null {
    const values = {
      owner: env.AIDLC_GITHUB_OWNER,
      repository: env.AIDLC_GITHUB_REPOSITORY,
      workflowId: env.AIDLC_GITHUB_WORKFLOW_ID,
      defaultBranch: env.AIDLC_GITHUB_DEFAULT_BRANCH,
      token: env.AIDLC_GITHUB_INSTALLATION_TOKEN,
      tokenExpiresAt: env.AIDLC_GITHUB_TOKEN_EXPIRES_AT,
    };
    const {
      owner,
      repository,
      workflowId,
      defaultBranch,
      token,
      tokenExpiresAt,
    } = values;
    if (
      !owner ||
      !repository ||
      !workflowId ||
      !defaultBranch ||
      !token ||
      !tokenExpiresAt
    ) {
      return null;
    }
    const broker = new GitHubActionsBroker({
      owner,
      repository,
      workflowId,
      defaultBranch,
      token,
      tokenExpiresAt,
      liveAccepted: true,
    });
    return broker.ready ? broker : null;
  }

  async execute(
    input: CiExecutionRequest,
    onState?: (state: CiExecutionState) => Promise<void> | void,
  ): Promise<CiExecutionResult> {
    CandidateSnapshotSchema.parse(input.snapshot);
    if (
      !this.ready ||
      !SHA256.test(input.runId) ||
      !/^[a-z0-9][a-z0-9._-]*$/u.test(input.taskId) ||
      !Number.isSafeInteger(input.sequence) ||
      input.sequence < 1 ||
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1 ||
      input.attempt > 257 ||
      input.pipelineVersion !== 'm3-ci-v1' ||
      !SHA1.test(input.parentSha) ||
      !SHA256.test(input.snapshot.digest)
    ) {
      throw new Error('GitHub CI broker is not ready or candidate is invalid');
    }
    if (digestCandidateFiles(input.snapshot.files) !== input.snapshot.digest) {
      throw new Error('Candidate snapshot digest does not match its files');
    }
    const startedMonotonic = this.monotonicNow();
    const deadline =
      startedMonotonic + Math.min(this.timeoutMs, input.timeoutMs);
    const remaining = (): number => Math.max(0, deadline - this.monotonicNow());
    const trusted = await this.resolveTrustedWorkflow(remaining());
    const candidateSha = await this.publishCandidate(input, remaining);
    const id = requestId(input, candidateSha, trusted.id, trusted.revision);
    const candidateRef = refName(input);
    const runName = `M3 CI ${id}`;
    const priorRun = await this.findRun(runName, remaining());
    if (!priorRun) {
      await this.api(
        `/repos/${this.config.owner}/${this.config.repository}/actions/workflows/${encodeURIComponent(this.config.workflowId)}/dispatches`,
        'POST',
        {
          ref: this.config.defaultBranch,
          inputs: {
            request_id: id,
            run_id: input.runId,
            sequence: String(input.sequence),
            attempt: String(input.attempt),
            pipeline_version: input.pipelineVersion,
            workflow_id: String(trusted.id),
            candidate_ref: candidateRef,
            candidate_sha: candidateSha,
            candidate_digest: input.snapshot.digest,
          },
        },
        true,
        remaining(),
      );
    }
    let previousStateKey: string | undefined;
    const reportState = async (state: CiExecutionState): Promise<void> => {
      const key = `${state.status}:${state.workflowRunId ?? ''}`;
      if (key === previousStateKey) return;
      previousStateKey = key;
      await onState?.(state);
    };
    await reportState({
      status: 'queued',
      workflowRunId: priorRun?.id ?? null,
      workflowRevision: priorRun?.head_sha ?? null,
      queuedMs: null,
    });
    const run = await this.waitForRun(
      runName,
      deadline,
      remaining,
      reportState,
    );
    if (!run) {
      return Object.freeze({
        status: 'timed-out',
        candidateSha,
        candidateDigest: input.snapshot.digest,
        attempt: input.attempt,
        pipelineVersion: input.pipelineVersion,
        remoteAttempt: null,
        workflowRunId: null,
        workflowRevision: null,
        queuedMs: Math.max(0, this.monotonicNow() - startedMonotonic),
        executionMs: null,
        message: 'Trusted GitHub Actions run was not observed before timeout',
      });
    }
    if (
      run.workflow_id !== trusted.id ||
      run.path !== TRUSTED_WORKFLOW_PATH ||
      run.event !== 'workflow_dispatch' ||
      run.run_attempt < 1 ||
      run.head_sha !== trusted.revision ||
      run.head_branch !== this.config.defaultBranch ||
      !SHA1.test(run.head_sha) ||
      !Number.isSafeInteger(run.id)
    ) {
      throw new Error(
        'GitHub returned a workflow run with an invalid identity',
      );
    }
    const queuedMs = run.run_started_at
      ? Math.max(0, Date.parse(run.run_started_at) - Date.parse(run.created_at))
      : null;
    const executionMs = run.run_started_at
      ? Math.max(0, Date.parse(run.updated_at) - Date.parse(run.run_started_at))
      : null;
    if (run.status !== 'completed') {
      return Object.freeze({
        status: 'timed-out',
        candidateSha,
        candidateDigest: input.snapshot.digest,
        attempt: input.attempt,
        pipelineVersion: input.pipelineVersion,
        remoteAttempt: run.run_attempt,
        workflowRunId: run.id,
        workflowRevision: run.head_sha,
        checkUrl: run.html_url,
        queuedMs,
        executionMs,
        message:
          'GitHub Actions run did not complete within its configured limit',
      });
    }
    const jobs = await this.api<WorkflowJobs>(
      `/repos/${this.config.owner}/${this.config.repository}/actions/runs/${run.id}/jobs?per_page=100`,
      'GET',
      undefined,
      false,
      remaining(),
    );
    const attestation = await this.readAttestation(
      run,
      input,
      candidateSha,
      candidateRef,
      id,
      trusted,
      remaining(),
    );
    const failedSteps = jobs.jobs.flatMap((job) =>
      job.steps
        .filter((step) => step.conclusion === 'failure')
        .map((step) => step.name.slice(0, 160)),
    );
    if (attestation.candidateConclusion !== run.conclusion) {
      throw new Error('Trusted CI attestation conclusion does not match run');
    }
    const passed = attestation.candidateConclusion === 'success';
    const cancelled = run.conclusion === 'cancelled';
    const status = passed ? 'passed' : cancelled ? 'cancelled' : 'failed';
    const runnerNames = [
      ...new Set(
        jobs.jobs
          .map((job) => job.runner_name)
          .filter((name): name is string => typeof name === 'string'),
      ),
    ];
    return Object.freeze({
      status,
      candidateSha,
      candidateDigest: input.snapshot.digest,
      attempt: input.attempt,
      pipelineVersion: input.pipelineVersion,
      remoteAttempt: run.run_attempt,
      workflowRunId: run.id,
      workflowRevision: run.head_sha,
      runnerName: runnerNames.join(', ').slice(0, 200) || null,
      checkUrl: run.html_url,
      queuedMs,
      executionMs,
      message: passed
        ? 'All trusted CI checks passed'
        : `CI failed (${run.conclusion ?? 'unknown'}); ${failedSteps.length ? `failed steps: ${failedSteps.join(', ')}` : 'inspect the recorded job status'}`,
    });
  }

  private async resolveTrustedWorkflow(
    timeoutMs: number,
  ): Promise<{ id: number; revision: string }> {
    const repo = `/repos/${this.config.owner}/${this.config.repository}`;
    const [workflow, ref] = await Promise.all([
      this.api<WorkflowMetadata>(
        `${repo}/actions/workflows/${encodeURIComponent(this.config.workflowId)}`,
        'GET',
        undefined,
        false,
        timeoutMs,
      ),
      this.api<GitRef>(
        `${repo}/git/ref/heads/${this.config.defaultBranch.split('/').map(encodeURIComponent).join('/')}`,
        'GET',
        undefined,
        false,
        timeoutMs,
      ),
    ]);
    if (
      !Number.isSafeInteger(workflow.id) ||
      workflow.state !== 'active' ||
      workflow.path !== TRUSTED_WORKFLOW_PATH ||
      !SHA1.test(ref.object.sha)
    ) {
      throw new Error('Trusted workflow or default branch identity is invalid');
    }
    return { id: workflow.id, revision: ref.object.sha };
  }

  private async readAttestation(
    run: WorkflowRun,
    input: CiExecutionRequest,
    candidateSha: string,
    candidateRef: string,
    id: string,
    trusted: { id: number; revision: string },
    timeoutMs: number,
  ): Promise<Attestation> {
    const checks = await this.api<CheckRunList>(
      `/repos/${this.config.owner}/${this.config.repository}/commits/${trusted.revision}/check-runs?check_name=aidlc-m3-attestation-${id}&filter=all&per_page=100`,
      'GET',
      undefined,
      false,
      timeoutMs,
    );
    const externalId = `${id}:${run.id}:${run.run_attempt}`;
    const matches = checks.check_runs.filter(
      (check) => check.external_id === externalId,
    );
    if (matches.length !== 1) {
      throw new Error('Trusted CI attestation is missing or ambiguous');
    }
    const check = matches[0]!;
    if (
      check.name !== `aidlc-m3-attestation-${id}` ||
      check.head_sha !== trusted.revision ||
      check.status !== 'completed' ||
      check.conclusion !== 'success' ||
      check.details_url !== run.html_url ||
      check.app?.slug !== 'github-actions' ||
      typeof check.output.summary !== 'string'
    ) {
      throw new Error('Trusted CI attestation check identity is invalid');
    }
    let value: unknown;
    try {
      value = JSON.parse(check.output.summary);
    } catch (error) {
      throw new Error('Trusted CI attestation is invalid JSON', {
        cause: error,
      });
    }
    const expected: Attestation = {
      schemaVersion: 1,
      requestId: id,
      runId: input.runId,
      sequence: input.sequence,
      attempt: input.attempt,
      pipelineVersion: input.pipelineVersion,
      candidateRef,
      candidateSha,
      candidateDigest: input.snapshot.digest,
      workflowId: trusted.id,
      workflowPath: TRUSTED_WORKFLOW_PATH,
      workflowRevision: trusted.revision,
      workflowRunId: run.id,
      workflowRunAttempt: run.run_attempt,
      candidateConclusion: run.conclusion ?? '',
    };
    if (JSON.stringify(value) !== JSON.stringify(expected)) {
      throw new Error('Trusted CI attestation does not match the request');
    }
    return expected;
  }

  private async publishCandidate(
    input: CiExecutionRequest,
    remaining: () => number,
  ): Promise<string> {
    const repo = `/repos/${this.config.owner}/${this.config.repository}`;
    const baseCommit = await this.api<CommitResponse>(
      `${repo}/git/commits/${input.parentSha}`,
      'GET',
      undefined,
      false,
      remaining(),
    );
    if (
      baseCommit.sha !== input.parentSha ||
      !SHA1.test(baseCommit.tree?.sha ?? '') ||
      typeof baseCommit.message !== 'string' ||
      !Array.isArray(baseCommit.parents) ||
      baseCommit.parents.some((parent) => !SHA1.test(parent?.sha ?? ''))
    ) {
      throw new Error('GitHub returned an invalid starter commit identity');
    }
    const tree = [];
    for (const file of input.snapshot.files) {
      if (
        file.path
          .split('/')
          .some(
            (part) =>
              part === '.git' || part === '.adlc' || part === '.experiment-ci',
          ) ||
        file.path === '.experiment-ci-request.json' ||
        file.path.includes('\\') ||
        file.path.startsWith('/') ||
        file.path
          .split('/')
          .some((part) => part === '' || part === '.' || part === '..')
      ) {
        throw new Error('Candidate includes a reserved or invalid file path');
      }
      const bytes = Buffer.from(file.contentBase64, 'base64');
      if (
        bytes.toString('base64') !== file.contentBase64 ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      ) {
        throw new Error(`Candidate content hash mismatch: ${file.path}`);
      }
      const blob = await this.api<{ sha: string }>(
        `${repo}/git/blobs`,
        'POST',
        {
          content: file.contentBase64,
          encoding: 'base64',
        },
        false,
        remaining(),
      );
      if (!SHA1.test(blob.sha))
        throw new Error('GitHub returned an invalid blob SHA');
      tree.push({
        path: file.path,
        mode: file.mode,
        type: 'blob',
        sha: blob.sha,
      });
    }
    const treeResponse = await this.api<{ sha: string }>(
      `${repo}/git/trees`,
      'POST',
      {
        tree,
      },
      false,
      remaining(),
    );
    if (!SHA1.test(treeResponse.sha))
      throw new Error('GitHub returned an invalid tree SHA');
    const message = `M3 candidate ${input.runId} ${input.sequence} ${input.snapshot.digest}`;
    const ref = `refs/heads/${refName(input)}`;
    const verifyExisting = async (): Promise<string | null> => {
      try {
        const existing = await this.api<{ object: { sha: string } }>(
          `${repo}/git/ref/${ref.slice('refs/'.length)}`,
          'GET',
          undefined,
          false,
          remaining(),
        );
        const commit = await this.api<CommitResponse>(
          `${repo}/git/commits/${existing.object.sha}`,
          'GET',
          undefined,
          false,
          remaining(),
        );
        if (
          commit.sha === existing.object.sha &&
          commit.tree.sha === treeResponse.sha &&
          commit.message === message &&
          commit.parents.length === 1 &&
          commit.parents[0]?.sha === baseCommit.sha
        ) {
          return commit.sha;
        }
        throw new Error('Existing candidate ref has different content');
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('GitHub API request failed (404)')
        ) {
          return null;
        }
        throw error;
      }
    };
    const prior = await verifyExisting();
    if (prior) return prior;
    const commit = await this.api<{ sha: string }>(
      `${repo}/git/commits`,
      'POST',
      {
        message,
        tree: treeResponse.sha,
        parents: [baseCommit.sha],
      },
      false,
      remaining(),
    );
    if (!SHA1.test(commit.sha))
      throw new Error('GitHub returned an invalid candidate SHA');
    try {
      await this.api(
        `${repo}/git/refs`,
        'POST',
        { ref, sha: commit.sha },
        true,
        remaining(),
      );
      return commit.sha;
    } catch (error) {
      const raced = await verifyExisting();
      if (raced) return raced;
      throw error;
    }
  }

  private async waitForRun(
    displayTitle: string,
    deadline: number,
    remaining: () => number,
    onState?: (state: CiExecutionState) => Promise<void> | void,
  ): Promise<WorkflowRun | null> {
    let observed: WorkflowRun | null = null;
    while (this.monotonicNow() < deadline) {
      const run = await this.findRun(displayTitle, remaining());
      if (run) {
        observed = run;
        if (run.status !== 'completed') {
          await onState?.({
            status: run.status === 'queued' ? 'queued' : 'running',
            workflowRunId: run.id,
            workflowRevision: run.head_sha,
            queuedMs: run.run_started_at
              ? Math.max(
                  0,
                  Date.parse(run.run_started_at) - Date.parse(run.created_at),
                )
              : null,
          });
        }
        if (run.status === 'completed') return run;
      }
      await this.sleep(
        Math.min(
          this.pollIntervalMs,
          Math.max(0, deadline - this.monotonicNow()),
        ),
      );
    }
    return observed;
  }

  private async findRun(
    displayTitle: string,
    timeoutMs = 30_000,
  ): Promise<WorkflowRun | null> {
    const result = await this.api<WorkflowRunList>(
      `/repos/${this.config.owner}/${this.config.repository}/actions/workflows/${encodeURIComponent(this.config.workflowId)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(this.config.defaultBranch)}&per_page=100`,
      'GET',
      undefined,
      false,
      timeoutMs,
    );
    return (
      result.workflow_runs.find(
        (item) => item.display_title === displayTitle,
      ) ?? null
    );
  }

  private async api<T = unknown>(
    path: string,
    method = 'GET',
    body?: unknown,
    allowEmpty = false,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (!this.ready) {
      throw new Error('GitHub App credential is unavailable or near expiry');
    }
    const response = await this.fetcher(`${this.apiBase}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.config.token}`,
        'X-GitHub-Api-Version': API_VERSION,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(
        Math.max(1, Math.floor(Math.min(30_000, timeoutMs))),
      ),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
      let message = `GitHub API request failed (${response.status})`;
      try {
        const parsed = JSON.parse(detail) as GitHubError;
        if (parsed.message) {
          const safeMessage = parsed.message
            .split(this.config.token)
            .join('[redacted]');
          message += `: ${safeMessage.slice(0, 300)}`;
        }
      } catch {
        // Keep non-JSON response bodies out of the diagnostic.
      }
      throw new Error(message);
    }
    if (allowEmpty && response.status === 204) return undefined as T;
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
      throw new Error('GitHub API response exceeded the size limit');
    }
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new Error('GitHub API returned invalid JSON', { cause: error });
    }
  }
}
