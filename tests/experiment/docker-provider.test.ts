import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DockerIsolationProvider } from '../../src/experiment/docker-provider.js';
import { instructionsForGroup } from '../../src/experiment/instructions.js';
import { workerDispatchInstructions } from '../../src/experiment/workspace.js';
import { snapshotCandidate } from '../../src/experiment/candidate.js';

const enabled = process.env.AIDLC_DOCKER_TEST === '1';
const roots: string[] = [];
const cleanupProviders: Array<{
  readonly provider: DockerIsolationProvider;
  readonly workspaces: Array<
    Awaited<ReturnType<DockerIsolationProvider['provision']>>
  >;
}> = [];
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
  for (const entry of cleanupProviders.splice(0)) {
    await Promise.all(
      entry.workspaces.map((workspace) =>
        entry.provider.release(workspace).catch(() => undefined),
      ),
    );
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('production Docker worker isolation provider', () => {
  it.skipIf(!enabled)(
    'launches a bounded worker, captures real results, times out, and retains isolated artifacts',
    async () => {
      const parent = await mkdtemp(
        join(dirname(process.cwd()), '.aidlc-m2-docker-test-'),
      );
      roots.push(parent);
      const { root: sourceRoot, revision } = await createStarter(parent);
      const brief = 'deterministic provider integration task';
      const briefDigest = createHash('sha256').update(brief).digest('hex');
      const timeoutBrief = 'deterministic timeout test';
      const timeoutBriefDigest = createHash('sha256')
        .update(timeoutBrief)
        .digest('hex');
      const provider = await DockerIsolationProvider.open({
        sourceRoot,
        workspaceParent: parent,
        image: IMAGE,
        workerCommand: [
          'node',
          '-e',
          `const fs=require('node:fs');
const crypto=require('node:crypto');
const t=JSON.parse(fs.readFileSync(process.env.EXPERIMENT_TASK_INPUT,'utf8'));
if(t.taskId==='timeout-task'){setTimeout(()=>{},5000);}
else if(t.taskId==='ci-task'){
 if(!t.developmentCiAssigned||!process.env.EXPERIMENT_CI_REQUEST||!process.env.EXPERIMENT_CI_FEEDBACK)process.exit(20);
 if(process.env.AIDLC_GITHUB_INSTALLATION_TOKEN||process.env.GITHUB_TOKEN)process.exit(21);
 const requestId=crypto.randomUUID();
 fs.writeFileSync(process.env.EXPERIMENT_CI_REQUEST,JSON.stringify({version:1,requestId,sequence:1}));
 const deadline=Date.now()+1200;
 const poll=()=>{if(fs.existsSync(process.env.EXPERIMENT_CI_FEEDBACK)){const f=JSON.parse(fs.readFileSync(process.env.EXPERIMENT_CI_FEEDBACK,'utf8'));if(f.requestId!==requestId||f.sequence!==1||f.status!=='passed')process.exit(22);console.log('ci-feedback-ok');return;}if(Date.now()>deadline)process.exit(23);setTimeout(poll,50);};poll();
}
else {
 if(t.developmentCiAssigned!==false||process.env.EXPERIMENT_CI_REQUEST||process.env.EXPERIMENT_CI_FEEDBACK||fs.existsSync('/run/ci-feedback'))process.exit(24);
 if(t.taskId!=='fixture-task'||t.brief!=='deterministic provider integration task')process.exit(9);
 fs.writeFileSync('/workspace/worker-result.txt',Buffer.from(t.files[0].contentBase64,'base64'));
 console.log('worker-output-ok');console.error('worker-diagnostic-ok');
}`,
        ],
        memoryBytes: 128 * 1024 * 1024,
        cpuCount: 1,
        processLimit: 32,
        timeoutMs: 1_500,
        temporaryBytes: 16 * 1024 * 1024,
      });
      const cleanup = {
        provider,
        workspaces: [] as Array<
          Awaited<ReturnType<DockerIsolationProvider['provision']>>
        >,
      };
      cleanupProviders.push(cleanup);

      const successWorkspace = await provider.provision({
        scheduledRunId: 'a'.repeat(64),
        taskId: 'fixture-task',
        starterRevision: revision,
        briefDigest,
      });
      cleanup.workspaces.push(successWorkspace);
      const secondWorkspace = await provider.provision({
        scheduledRunId: 'b'.repeat(64),
        taskId: 'timeout-task',
        starterRevision: revision,
        briefDigest: timeoutBriefDigest,
      });
      cleanup.workspaces.push(secondWorkspace);
      expect(successWorkspace.id).not.toBe(secondWorkspace.id);

      const session = await provider.launch(successWorkspace, {
        task: {
          taskId: 'fixture-task',
          briefDigest,
          brief,
          files: [
            {
              path: 'input/authorized.txt',
              contentBase64: Buffer.from('authorized-only').toString('base64'),
            },
          ],
        },
        instructions: workerDispatchInstructions(instructionsForGroup('A')),
      });
      const result = await provider.collect(session);
      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.usage).toBeNull();
      expect(result.stdout).toContain('worker-output-ok');
      expect(result.stderr).toContain('worker-diagnostic-ok');
      const workspaceName = (await readdir(parent)).find((name) =>
        name.startsWith('run-'),
      );
      if (!workspaceName)
        throw new Error('Retained run workspace was not found');
      await expect(
        readFile(join(parent, workspaceName, 'worker-result.txt'), 'utf8'),
      ).resolves.toBe('authorized-only');

      const timeoutSession = await provider.launch(secondWorkspace, {
        task: {
          taskId: 'timeout-task',
          briefDigest: timeoutBriefDigest,
          brief: timeoutBrief,
          files: [],
        },
        instructions: workerDispatchInstructions(instructionsForGroup('A')),
      });
      const timeoutResult = await provider.collect(timeoutSession);
      expect(timeoutResult.timedOut).toBe(true);
      expect(timeoutResult.usage).toBeNull();

      const ciWorkspace = await provider.provision({
        scheduledRunId: 'c'.repeat(64),
        taskId: 'ci-task',
        starterRevision: revision,
        briefDigest,
      });
      cleanup.workspaces.push(ciWorkspace);
      const ciSession = await provider.launch(ciWorkspace, {
        task: { taskId: 'ci-task', briefDigest, brief, files: [] },
        instructions: workerDispatchInstructions(instructionsForGroup('B')),
      });
      const ciResult = await provider.collect(ciSession, {
        async onCiRequest(request, candidate) {
          expect(request.sequence).toBe(1);
          expect(candidate.digest).toMatch(/^[a-f0-9]{64}$/u);
          return {
            version: 1,
            requestId: request.requestId,
            sequence: request.sequence,
            attempt: request.sequence,
            pipelineVersion: 'm3-ci-v1',
            status: 'passed',
            candidateDigest: candidate.digest,
            message: 'synthetic CI passed',
            queuedMs: null,
            executionMs: null,
            receivedAt: new Date().toISOString(),
          };
        },
      });
      expect(ciResult.exitCode, JSON.stringify(ciResult)).toBe(0);
      expect(ciResult.stdout).toContain('ci-feedback-ok');

      const stageRoot = join(parent, 'stage-candidate');
      await mkdir(stageRoot);
      await writeFile(
        join(stageRoot, 'Dockerfile'),
        `FROM ${IMAGE}\nCMD ["node", "-e", "setInterval(() => {}, 60000)"]\n`,
      );
      const stageSnapshot = await snapshotCandidate(stageRoot);
      const stageResult = await provider.stageCandidate(
        'd'.repeat(64),
        stageSnapshot,
        {
          dockerfile: 'Dockerfile',
          smokeCommand: ['node', '-e', 'process.exit(0)'],
        },
        60_000,
      );
      expect(stageResult.status, stageResult.message).toBe('passed');
      expect(stageResult.cleanupSucceeded).toBe(true);

      await provider.release(successWorkspace);
      await provider.release(secondWorkspace);
    },
    90_000,
  );
});
