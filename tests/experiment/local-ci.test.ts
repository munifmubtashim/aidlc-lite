import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { digestCandidateFiles } from '../../src/experiment/candidate.js';
import { CI_PIPELINE_VERSION } from '../../src/experiment/ci-contract.js';
import { LocalDockerCiBroker } from '../../src/experiment/local-ci.js';
import {
  LOCAL_CI_COMMANDS,
  LOCAL_CI_MOUNT_POLICY,
  validateLocalCiRuntimeManifest,
} from '../../src/experiment/docker-provider.js';

const files = [
  {
    path: 'package.json',
    mode: '100644' as const,
    contentBase64: Buffer.from('{}\n').toString('base64'),
    sha256: createHash('sha256').update('{}\n').digest('hex'),
  },
];
const snapshot = {
  version: 1 as const,
  digest: digestCandidateFiles(files),
  totalBytes: Buffer.byteLength('{}\n'),
  files,
};

describe('local Docker CI broker', () => {
  it('uses only the trusted offline pipeline and local Node headers', () => {
    expect(LOCAL_CI_COMMANDS[0]?.[2]).toContain('npm ci --offline');
    expect(LOCAL_CI_COMMANDS[0]?.[2]).toContain('--nodedir=/usr/local');
    expect(LOCAL_CI_MOUNT_POLICY).toEqual({
      workspace: 'exec,rw,nosuid,nodev,uid=1000,gid=1000,mode=0700',
      temporary: 'rw,noexec,nosuid',
    });
    expect(LOCAL_CI_COMMANDS[1]).toEqual(['node', 'scripts/build-native.mjs']);
    expect(LOCAL_CI_COMMANDS[2]).toEqual([
      'bash',
      '-n',
      'scripts/check-environment.sh',
      'scripts/install.sh',
      'scripts/dev-check.sh',
      'scripts/provision-local-ci-runtime.sh',
    ]);
    expect(LOCAL_CI_COMMANDS[3]).toEqual([
      'node',
      'node_modules/typescript/bin/tsc',
      '--noEmit',
      '-p',
      'tsconfig.json',
    ]);
    expect(LOCAL_CI_COMMANDS[4]?.slice(0, 3)).toEqual([
      'node',
      'node_modules/eslint/bin/eslint.js',
      '.',
    ]);
    expect(LOCAL_CI_COMMANDS.at(-5)).toEqual([
      'node',
      'node_modules/typescript/bin/tsc',
      '-p',
      'tsconfig.build.json',
    ]);
    expect(LOCAL_CI_COMMANDS.at(-4)).toEqual([
      'node',
      'node_modules/vitest/vitest.mjs',
      'run',
      'tests',
    ]);
    expect(LOCAL_CI_COMMANDS.at(-1)).toContain('--metrics=off');
  });

  it('validates pinned runtime identity and bounded offline security-input age', () => {
    const now = Date.parse('2026-11-26T00:00:00.000Z');
    const runtime = {
      version: 1,
      profile: 'aidlc-local-ci-v1',
      nodeMajor: 24,
      pythonMajor: 3,
      npmCacheLockDigest: 'b'.repeat(64),
      gitleaksVersion: '8.30.1',
      semgrepVersion: '1.186.0',
      gitleaksConfigDigest: 'c'.repeat(64),
      semgrepRulesDigest: 'd'.repeat(64),
      securityInputsUpdatedAt: '2026-11-01T00:00:00.000Z',
      baseImage: 'node:24.14.0-bookworm@sha256:' + 'e'.repeat(64),
    };
    expect(
      validateLocalCiRuntimeManifest(runtime, 'aidlc-local-ci-v1', now),
    ).toBe('b'.repeat(64));
    expect(() =>
      validateLocalCiRuntimeManifest(runtime, 'aidlc-other-profile', now),
    ).toThrow('invalid or stale');
    expect(() =>
      validateLocalCiRuntimeManifest(
        { ...runtime, securityInputsUpdatedAt: '2026-09-01T00:00:00.000Z' },
        'aidlc-local-ci-v1',
        now,
      ),
    ).toThrow('invalid or stale');
  });

  it('attributes measured local execution to the exact candidate without remote identity', async () => {
    const executeLocalCi = vi.fn().mockResolvedValue({
      status: 'passed',
      elapsedMs: 42,
      message: 'pipeline passed',
      cleanupSucceeded: true,
    });
    const broker = new LocalDockerCiBroker({
      dispatchEnabled: true,
      localCiReady: true,
      localCiConfigurationDigest: 'e'.repeat(64),
      executeLocalCi,
    });
    const onState = vi.fn();
    const result = await broker.execute(
      {
        runId: 'a'.repeat(64),
        taskId: 'task-1',
        sequence: 2,
        attempt: 2,
        pipelineVersion: CI_PIPELINE_VERSION,
        parentSha: 'b'.repeat(40),
        timeoutMs: 5_000,
        snapshot,
      },
      onState,
    );

    expect(executeLocalCi).toHaveBeenCalledWith(
      'a'.repeat(64),
      snapshot,
      5_000,
    );
    expect(onState).toHaveBeenCalledWith({
      status: 'running',
      workflowRunId: null,
      workflowRevision: null,
      queuedMs: null,
    });
    expect(result).toMatchObject({
      status: 'passed',
      candidateSha: null,
      candidateDigest: snapshot.digest,
      attempt: 2,
      remoteAttempt: null,
      workflowRunId: null,
      workflowRevision: null,
      queuedMs: null,
      executionMs: 42,
      cleanupSucceeded: true,
    });
  });

  it('preserves real failure and timeout states and fails closed when unavailable', async () => {
    const executor = {
      dispatchEnabled: true,
      localCiReady: true,
      localCiConfigurationDigest: 'e'.repeat(64),
      executeLocalCi: vi
        .fn()
        .mockResolvedValueOnce({
          status: 'failed',
          elapsedMs: 10,
          message: 'fixed check failed',
          cleanupSucceeded: true,
        })
        .mockResolvedValueOnce({
          status: 'timed-out',
          elapsedMs: 20,
          message: 'budget exceeded',
          cleanupSucceeded: true,
        }),
    };
    const broker = new LocalDockerCiBroker(executor);
    const request = {
      runId: 'c'.repeat(64),
      taskId: 'task-1',
      sequence: 1,
      attempt: 1,
      pipelineVersion: CI_PIPELINE_VERSION as typeof CI_PIPELINE_VERSION,
      parentSha: 'd'.repeat(40),
      timeoutMs: 1_000,
      snapshot,
    } as const;
    await expect(broker.execute(request)).resolves.toMatchObject({
      status: 'failed',
      message: 'fixed check failed',
    });
    await expect(broker.execute(request)).resolves.toMatchObject({
      status: 'timed-out',
    });
    await expect(
      new LocalDockerCiBroker({ ...executor, dispatchEnabled: false }).execute(
        request,
      ),
    ).rejects.toThrow('Local Docker CI is not verified');
  });
});
