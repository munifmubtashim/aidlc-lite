import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { snapshotCandidate } from '../../src/experiment/candidate.js';
import { CI_PIPELINE_VERSION } from '../../src/experiment/ci-contract.js';
import {
  GitHubActionsBroker,
  type CiFetch,
  type GitHubActionsConfig,
} from '../../src/experiment/github-actions.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'aidlc-m3-ci-'));
  roots.push(root);
  return root;
}

const config: GitHubActionsConfig = {
  owner: 'researcher',
  repository: 'synthetic-project',
  workflowId: 'experiment-ci.yml',
  defaultBranch: 'main',
  token: 'ghs_example_token_that_is_not_a_secret_123456',
  tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  liveAccepted: true,
  apiBase: 'https://api.github.test',
  timeoutMs: 1_000,
  pollIntervalMs: 100,
};

async function executeMockBroker(
  options: {
    readonly attempt?: number;
    readonly malformedBaseCommit?: boolean;
    readonly mutateAttestation?: (attestation: Record<string, unknown>) => void;
    readonly mutateRun?: (run: Record<string, unknown>) => void;
  } = {},
) {
  const root = await tempRoot();
  await writeFile(join(root, 'README.md'), 'synthetic candidate\n');
  const snapshot = await snapshotCandidate(root);
  let runQueries = 0;
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const fetcher: CiFetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = String(init?.body ?? '');
    calls.push({ url: `${url.pathname}${url.search}`, method, body });
    if (url.pathname.endsWith('/actions/workflows/experiment-ci.yml')) {
      return Response.json({
        id: 77,
        path: '.github/workflows/experiment-ci.yml',
        state: 'active',
      });
    }
    if (url.pathname.endsWith('/git/ref/heads/main')) {
      return Response.json({ object: { sha: '1'.repeat(40) } });
    }
    if (url.pathname.includes('/git/commits/')) {
      if (options.malformedBaseCommit) {
        return Response.json({ sha: 'b'.repeat(40) });
      }
      return Response.json({
        sha: 'b'.repeat(40),
        tree: { sha: 'c'.repeat(40) },
        message: 'starter',
        parents: [],
      });
    }
    if (url.pathname.endsWith('/git/blobs')) {
      return Response.json({ sha: 'd'.repeat(40) }, { status: 201 });
    }
    if (url.pathname.endsWith('/git/trees')) {
      return Response.json({ sha: 'e'.repeat(40) }, { status: 201 });
    }
    if (url.pathname.includes('/git/ref/heads/aidlc-experiments/')) {
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }
    if (url.pathname.endsWith('/git/commits') && method === 'POST') {
      return Response.json({ sha: 'f'.repeat(40) }, { status: 201 });
    }
    if (url.pathname.endsWith('/git/refs')) {
      return Response.json({}, { status: 201 });
    }
    if (url.pathname.endsWith('/dispatches'))
      return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/runs')) {
      runQueries += 1;
      if (runQueries === 1) return Response.json({ workflow_runs: [] });
      const dispatch = JSON.parse(
        calls.find((call) => call.url.endsWith('/dispatches'))!.body,
      ) as { inputs: { request_id: string } };
      const run: Record<string, unknown> = {
        id: 91,
        workflow_id: 77,
        path: '.github/workflows/experiment-ci.yml',
        event: 'workflow_dispatch',
        run_attempt: 1,
        display_title: `M3 CI ${dispatch.inputs.request_id}`,
        status: 'completed',
        conclusion: 'success',
        created_at: new Date(1_000).toISOString(),
        run_started_at: new Date(2_000).toISOString(),
        updated_at: new Date(3_000).toISOString(),
        head_branch: 'main',
        head_sha: '1'.repeat(40),
        html_url:
          'https://github.com/researcher/synthetic-project/actions/runs/91',
      };
      options.mutateRun?.(run);
      const runs = [
        runQueries === 2
          ? {
              ...run,
              status: 'in_progress',
              conclusion: null,
              run_started_at: new Date(2_000).toISOString(),
            }
          : run,
      ];
      return Response.json({ workflow_runs: runs });
    }
    if (url.pathname.endsWith('/jobs')) {
      return Response.json({
        jobs: [{ steps: [{ name: 'Run tests', conclusion: 'success' }] }],
      });
    }
    if (url.pathname.endsWith('/check-runs')) {
      const dispatch = JSON.parse(
        calls.find((call) => call.url.endsWith('/dispatches'))!.body,
      ) as {
        inputs: {
          request_id: string;
          run_id: string;
          sequence: string;
          attempt: string;
          pipeline_version: string;
          workflow_id: string;
          candidate_ref: string;
          candidate_sha: string;
          candidate_digest: string;
        };
      };
      const i = dispatch.inputs;
      const attestation: Record<string, unknown> = {
        schemaVersion: 1,
        requestId: i.request_id,
        runId: i.run_id,
        sequence: Number(i.sequence),
        attempt: Number(i.attempt),
        pipelineVersion: i.pipeline_version,
        candidateRef: i.candidate_ref,
        candidateSha: i.candidate_sha,
        candidateDigest: i.candidate_digest,
        workflowId: Number(i.workflow_id),
        workflowPath: '.github/workflows/experiment-ci.yml',
        workflowRevision: '1'.repeat(40),
        workflowRunId: 91,
        workflowRunAttempt: 1,
        candidateConclusion: 'success',
      };
      options.mutateAttestation?.(attestation);
      return Response.json({
        check_runs: [
          {
            id: 321,
            name: `aidlc-m3-attestation-${i.request_id}`,
            external_id: `${i.request_id}:91:1`,
            head_sha: '1'.repeat(40),
            status: 'completed',
            conclusion: 'success',
            details_url:
              'https://github.com/researcher/synthetic-project/actions/runs/91',
            app: { slug: 'github-actions' },
            output: { summary: JSON.stringify(attestation) },
          },
        ],
      });
    }
    throw new Error(
      `Unexpected mock GitHub API request ${method} ${url.pathname}`,
    );
  };
  const broker = new GitHubActionsBroker(
    {
      ...config,
      tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    fetcher,
    () => 1_000,
    async () => undefined,
  );
  const states: string[] = [];
  const result = await broker.execute(
    {
      runId: 'a'.repeat(64),
      taskId: 'task-1',
      sequence: 1,
      attempt: options.attempt ?? 1,
      pipelineVersion: CI_PIPELINE_VERSION,
      parentSha: 'b'.repeat(40),
      timeoutMs: 500,
      snapshot,
    },
    (state) => {
      states.push(state.status);
    },
  );
  return { calls, result, snapshot, states };
}

describe('candidate snapshots', () => {
  it('hashes sorted binary content and excludes control metadata', async () => {
    const root = await tempRoot();
    await mkdir(join(root, '.git'));
    await mkdir(join(root, '.adlc'));
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'binary.dat'), Buffer.from([0, 255, 1]));
    await writeFile(join(root, '.git', 'private'), 'excluded');
    await writeFile(join(root, '.adlc', 'private'), 'excluded');

    const snapshot = await snapshotCandidate(root);
    expect(snapshot.files.map((file) => file.path)).toEqual(['src/binary.dat']);
    expect(Buffer.from(snapshot.files[0]!.contentBase64, 'base64')).toEqual(
      Buffer.from([0, 255, 1]),
    );
    expect(snapshot.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(snapshot.totalBytes).toBe(3);
  });

  it('rejects a symlink instead of following it into another path', async () => {
    const root = await tempRoot();
    const outside = join(root, 'outside');
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    await writeFile(outside, 'do not include');
    await symlink(outside, join(workspace, 'link'));

    await expect(snapshotCandidate(workspace)).rejects.toThrow(
      'Candidate symlinks are not allowed',
    );
  });

  it('recomputes the submitted content digest from the checked-out Git tree', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'sample.bin'), Buffer.from([0, 1, 255]));
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Candidate Fixture'], {
      cwd: root,
    });
    execFileSync('git', ['config', 'user.email', 'candidate@example.invalid'], {
      cwd: root,
    });
    execFileSync('git', ['add', 'sample.bin'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'candidate fixture'], { cwd: root });
    const candidateSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    const snapshot = await snapshotCandidate(root);
    execFileSync(process.execPath, ['scripts/verify-ci-candidate.mjs', root], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CANDIDATE_SHA: candidateSha,
        CANDIDATE_DIGEST: snapshot.digest,
      },
    });
    expect(() =>
      execFileSync(
        process.execPath,
        ['scripts/verify-ci-candidate.mjs', root],
        {
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            CANDIDATE_SHA: candidateSha,
            CANDIDATE_DIGEST: '0'.repeat(64),
          },
        },
      ),
    ).toThrow();
  });

  it('rejects tampered request identity in the trusted dispatch verifier', async () => {
    const runId = 'a'.repeat(64);
    const candidateSha = 'f'.repeat(40);
    const digest = 'd'.repeat(64);
    const workflowRevision = '1'.repeat(40);
    const values = {
      REQUEST_ID: createHash('sha256')
        .update(
          JSON.stringify([
            runId,
            1,
            1,
            CI_PIPELINE_VERSION,
            candidateSha,
            digest,
            77,
            workflowRevision,
          ]),
        )
        .digest('hex'),
      RUN_ID: runId,
      SEQUENCE: '1',
      ATTEMPT: '1',
      PIPELINE_VERSION: CI_PIPELINE_VERSION,
      WORKFLOW_ID: '77',
      CANDIDATE_REF: `aidlc-experiments/${runId}/1-${digest.slice(0, 20)}`,
      CANDIDATE_SHA: candidateSha,
      CANDIDATE_DIGEST: digest,
      WORKFLOW_SHA: workflowRevision,
    };
    const verify = (env: Record<string, string>): void => {
      execFileSync(process.execPath, ['scripts/verify-ci-dispatch.mjs'], {
        cwd: process.cwd(),
        env: { ...process.env, ...env },
        stdio: 'pipe',
      });
    };
    expect(() => verify(values)).not.toThrow();
    expect(() => verify({ ...values, ATTEMPT: '2' })).toThrow();
    expect(() =>
      verify({ ...values, CANDIDATE_SHA: '0'.repeat(40) }),
    ).toThrow();
  });
});

describe('trusted GitHub Actions broker', () => {
  it('hashes stable provider configuration while excluding credentials', () => {
    const first = new GitHubActionsBroker(config);
    const rotated = new GitHubActionsBroker({
      ...config,
      token: 'rotated-secret-token',
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });
    const changedRepo = new GitHubActionsBroker({
      ...config,
      repository: 'other-repository',
    });
    expect(first.configurationDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(rotated.configurationDigest).toBe(first.configurationDigest);
    expect(changedRepo.configurationDigest).not.toBe(first.configurationDigest);
    expect(first.configurationDigest).not.toContain(config.token);
  });

  it('uses Git Database commit fields and rejects a malformed starter response', async () => {
    const accepted = await executeMockBroker();
    expect(accepted.result.status).toBe('passed');
    await expect(
      executeMockBroker({ malformedBaseCommit: true }),
    ).rejects.toThrow('GitHub returned an invalid starter commit identity');
  });

  it('publishes the exact candidate and binds a successful run to its digest', async () => {
    const { result, snapshot, states, calls } = await executeMockBroker();

    expect(result).toMatchObject({
      status: 'passed',
      candidateSha: 'f'.repeat(40),
      candidateDigest: snapshot.digest,
      attempt: 1,
      pipelineVersion: CI_PIPELINE_VERSION,
      remoteAttempt: 1,
      workflowRunId: 91,
      workflowRevision: '1'.repeat(40),
    });
    expect(states).toContain('queued');
    expect(states).toContain('running');
    const dispatch = calls.find((call) => call.url.endsWith('/dispatches'));
    expect(dispatch?.body).toContain(snapshot.digest);
    expect(dispatch?.body).toContain('f'.repeat(40));
    expect(dispatch?.body).toContain('"attempt":"1"');
    expect(dispatch?.body).toContain(
      `"pipeline_version":"${CI_PIPELINE_VERSION}"`,
    );
    expect(
      calls.some((call) => call.url.includes('/check-runs?check_name=')),
    ).toBe(true);
    expect(calls.every((call) => !call.body.includes(config.token))).toBe(true);
  });

  it('rejects a same-title workflow run with a different candidate attestation', async () => {
    await expect(
      executeMockBroker({
        mutateAttestation: (value) => {
          value.candidateDigest = '0'.repeat(64);
        },
      }),
    ).rejects.toThrow('Trusted CI attestation does not match the request');
  });

  it('rejects an attestation for another experiment run', async () => {
    await expect(
      executeMockBroker({
        mutateAttestation: (value) => {
          value.runId = 'b'.repeat(64);
        },
      }),
    ).rejects.toThrow('Trusted CI attestation does not match the request');
  });

  it('binds the logical attempt into the dispatched request identity', async () => {
    const { calls, result } = await executeMockBroker({ attempt: 2 });
    const dispatch = JSON.parse(
      calls.find((call) => call.url.endsWith('/dispatches'))!.body,
    ) as { inputs: { request_id: string; attempt: string } };
    expect(result.attempt).toBe(2);
    expect(dispatch.inputs.attempt).toBe('2');
    expect(dispatch.inputs.request_id).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('rejects a same-title run from an unexpected workflow identity', async () => {
    await expect(
      executeMockBroker({
        mutateRun: (run) => {
          run.workflow_id = 999;
        },
      }),
    ).rejects.toThrow(
      'GitHub returned a workflow run with an invalid identity',
    );
  });

  it('requires the exact workflow file path reported by the Actions API', async () => {
    await expect(
      executeMockBroker({
        mutateRun: (run) => {
          run.path = '.github/workflows/untrusted.yml';
        },
      }),
    ).rejects.toThrow(
      'GitHub returned a workflow run with an invalid identity',
    );
  });

  it('rejects a stale GitHub Actions attempt attestation', async () => {
    await expect(
      executeMockBroker({
        mutateRun: (run) => {
          run.run_attempt = 2;
        },
      }),
    ).rejects.toThrow('Trusted CI attestation is missing or ambiguous');
  });

  it('does not become ready without a non-expired short-lived credential', () => {
    const broker = new GitHubActionsBroker({
      ...config,
      tokenExpiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(broker.ready).toBe(false);
    expect(
      new GitHubActionsBroker({ ...config, liveAccepted: false }).ready,
    ).toBe(false);
    expect(GitHubActionsBroker.fromEnvironment({})).toBeNull();
    expect(
      GitHubActionsBroker.fromEnvironment({
        AIDLC_GITHUB_OWNER: config.owner,
        AIDLC_GITHUB_REPOSITORY: config.repository,
        AIDLC_GITHUB_WORKFLOW_ID: config.workflowId,
        AIDLC_GITHUB_DEFAULT_BRANCH: config.defaultBranch,
        AIDLC_GITHUB_INSTALLATION_TOKEN: config.token,
        AIDLC_GITHUB_TOKEN_EXPIRES_AT: new Date(
          Date.now() + 60_000,
        ).toISOString(),
      }),
    ).toBeNull();
    const acceptanceEnv = {
      AIDLC_GITHUB_OWNER: config.owner,
      AIDLC_GITHUB_REPOSITORY: config.repository,
      AIDLC_GITHUB_WORKFLOW_ID: config.workflowId,
      AIDLC_GITHUB_DEFAULT_BRANCH: config.defaultBranch,
      AIDLC_GITHUB_INSTALLATION_TOKEN: config.token,
      AIDLC_GITHUB_TOKEN_EXPIRES_AT: new Date(
        Date.now() + 60_000,
      ).toISOString(),
      AIDLC_GITHUB_ACCEPTANCE_MODE: 'true',
    };
    expect(GitHubActionsBroker.fromEnvironment(acceptanceEnv)).toBeNull();
    expect(
      GitHubActionsBroker.fromAcceptanceEnvironment(acceptanceEnv)?.ready,
    ).toBe(true);
    expect(
      GitHubActionsBroker.fromAcceptanceEnvironment({
        ...acceptanceEnv,
        AIDLC_GITHUB_LIVE_ACCEPTED: 'true',
      }),
    ).toBeNull();
  });

  it('redacts the installation token if an API error reflects it', async () => {
    const broker = new GitHubActionsBroker(
      {
        ...config,
        tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      async () =>
        Response.json({ message: `invalid ${config.token}` }, { status: 401 }),
    );
    const root = await tempRoot();
    await writeFile(join(root, 'index.js'), 'ok');
    const snapshot = await snapshotCandidate(root);
    await expect(
      broker.execute({
        runId: 'a'.repeat(64),
        taskId: 'task-1',
        sequence: 1,
        attempt: 1,
        pipelineVersion: CI_PIPELINE_VERSION,
        parentSha: 'b'.repeat(40),
        timeoutMs: 500,
        snapshot,
      }),
    ).rejects.toThrow(`invalid [redacted]`);
  });

  it('keeps candidate checks credential-limited and publishes attestation separately', async () => {
    const workflow = await readFile(
      '.github/workflows/experiment-ci.yml',
      'utf8',
    );
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).not.toMatch(/pull_request_target|\n\s*push:/u);
    expect(workflow).toContain('contents: read');
    expect(workflow).toContain('checks: write');
    expect(
      workflow.match(/uses: actions\/checkout@[a-f0-9]{40}/gu),
    ).toHaveLength(3);
    expect(workflow).toContain('persist-credentials: false');
    expect(workflow).toContain('github.workflow_sha');
    expect(workflow).toContain('verify-ci-candidate.mjs');
    expect(workflow).toContain('verify-ci-dispatch.mjs');
    expect(workflow).toContain('publish-ci-attestation.mjs');
    expect(workflow.match(/run: env -i /gu)?.length).toBeGreaterThanOrEqual(8);
    expect(workflow).not.toContain('secrets.');
    expect(workflow).not.toContain('hidden-evaluation');
  });
});
