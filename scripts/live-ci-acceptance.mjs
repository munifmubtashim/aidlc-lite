import { randomUUID, createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  MAX_CANDIDATE_BYTES,
  MAX_CANDIDATE_FILE_BYTES,
  snapshotCandidate,
} from '../dist/experiment/candidate.js';
import { digestCandidateFiles } from '../dist/experiment/candidate.js';
import { CI_PIPELINE_VERSION } from '../dist/experiment/ci-contract.js';
import { GitHubActionsBroker } from '../dist/experiment/github-actions.js';
import { DevelopmentCiService } from '../dist/experiment/ci-service.js';
import { DockerIsolationProvider } from '../dist/experiment/docker-provider.js';
import { LocalDockerCiBroker } from '../dist/experiment/local-ci.js';
import { NativeFsBoundary as native } from '../dist/native-fs.js';
import { ExperimentStore } from '../dist/experiment/store.js';
import { createExperimentSchedule } from '../dist/experiment/schedule.js';
import { CandidateSnapshotSchema } from '../dist/experiment/ci-contract.js';
import { readRepositoryFile } from './live-ci-candidate.mjs';
import { trustedGitleaksPath } from './run-live-ci-acceptance.mjs';

const scanOnly = process.argv.includes('--scan-only');
const localColima = process.argv.includes('--local-colima');

const repositoryRoot = process.cwd();
const tempRoot = await mkdtemp(join(tmpdir(), 'aidlc-m3-live-ci-'));
const untrackedAllowlist = new Set([
  '.claude/agents/aidlc-reviewer.md',
  '.claude/skills/framework-maintenance/SKILL.md',
  '.claude/skills/group-c-protocol/SKILL.md',
  '.github/workflows/experiment-ci.yml',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  'docs/milestone-3-ci-setup.md',
  'docs/local-ci-runtime.md',
  'docs/assistant-compatibility.md',
  'scripts/live-ci-acceptance.mjs',
  'scripts/check-environment.sh',
  'scripts/dev-check.sh',
  'scripts/install.sh',
  'scripts/live-ci-candidate.mjs',
  'scripts/provision-local-ci-runtime.mjs',
  'scripts/provision-local-ci-runtime.sh',
  'scripts/run-live-ci-acceptance.mjs',
  'scripts/publish-ci-attestation.mjs',
  'scripts/run-live-ci-acceptance.mjs',
  'scripts/verify-ci-candidate.mjs',
  'scripts/verify-ci-dispatch.mjs',
  'src/experiment/candidate.ts',
  'src/experiment/ci-contract.ts',
  'src/experiment/ci-service.ts',
  'src/experiment/github-actions.ts',
  'src/experiment/local-ci.ts',
  'src/experiment/staging.ts',
  'tests/experiment/ci-controller.test.ts',
  'tests/experiment/ci.test.ts',
  'tests/experiment/live-ci-acceptance.test.mjs',
  'tests/experiment/live-ci-token.test.mjs',
  'tests/experiment/local-ci.test.ts',
  'tests/experiment/staging.test.ts',
  'tests/gitleaks-installer.test.ts',
  'tests/shell-automation.test.ts',
  'runtime/local-ci/Dockerfile',
  'runtime/local-ci/install-gitleaks.d.mts',
  'runtime/local-ci/install-gitleaks.mjs',
  'runtime/local-ci/gitleaks.toml',
  'runtime/local-ci/security-inputs.json',
  'runtime/local-ci/semgrep-rules/security.yml',
  'runtime/local-ci/empty-ignore/.keep',
]);
function gitPaths(args) {
  return execFileSync('git', [...args, '-z'], {
    cwd: repositoryRoot,
    encoding: 'buffer',
  })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
}

function dockerForLocalScan(args) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 90_000,
    env: {
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? '',
      DOCKER_CONTEXT: 'colima',
    },
  });
  if (result.error || result.status !== 0) {
    const diagnostic = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
      .replace(/[\r\n\0]/gu, ' ')
      .slice(-1_200);
    throw new Error(
      `Pinned local Gitleaks candidate scan did not pass (exit ${result.status ?? 'spawn-error'}): ${diagnostic}`,
    );
  }
}

async function scanWithPinnedLocalRuntime(snapshot, imageTag, imageDigest) {
  const imageId = execFileSync(
    'docker',
    ['image', 'inspect', '--format', '{{.Id}}', imageTag],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME ?? '',
        DOCKER_CONTEXT: 'colima',
      },
    },
  ).trim();
  if (imageId !== imageDigest) {
    throw new Error(
      'Local scanner image tag does not match its pinned image ID',
    );
  }
  const root = await mkdtemp(
    join(dirname(repositoryRoot), '.aidlc-local-gitleaks-'),
  );
  try {
    await chmod(root, 0o755);
    for (const file of snapshot.files) {
      const destination = join(root, ...file.path.split('/'));
      await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
      await writeFile(destination, Buffer.from(file.contentBase64, 'base64'), {
        mode: 0o644,
        flag: 'wx',
      });
    }
    const source = await realpath(root);
    dockerForLocalScan([
      'run',
      '--rm',
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt',
      'no-new-privileges=true',
      '--pids-limit',
      '64',
      '--memory',
      String(512 * 1024 * 1024),
      '--memory-swap',
      String(512 * 1024 * 1024),
      '--cpus',
      '1',
      '--user',
      '1000:1000',
      '--mount',
      `type=bind,src=${source},dst=/input,readonly`,
      imageDigest.slice('sha256:'.length),
      'gitleaks',
      'dir',
      '--no-banner',
      '--redact=100',
      '--ignore-gitleaks-allow',
      '--gitleaks-ignore-path=/opt/aidlc/empty-ignore',
      '--config=/opt/aidlc/gitleaks.toml',
      '/input',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

try {
  const tracked = gitPaths(['ls-files', '--cached']);
  const deleted = new Set(gitPaths(['ls-files', '--deleted']));
  const untracked = gitPaths(['ls-files', '--others', '--exclude-standard']);
  for (const path of untracked) {
    if (!untrackedAllowlist.has(path)) {
      throw new Error(`Unreviewed untracked acceptance input: ${path}`);
    }
  }

  const rootHandle = native.openReadRoot(repositoryRoot);
  try {
    const paths = [...new Set([...tracked, ...untracked])].sort();
    let copiedBytes = 0;
    for (const relativePath of paths) {
      if (deleted.has(relativePath)) continue;
      const parts = relativePath.split('/');
      if (
        parts.some((part) =>
          ['.git', '.adlc', '.experiment-ci', 'node_modules'].includes(part),
        )
      ) {
        continue;
      }
      const byteLimit = Math.min(
        MAX_CANDIDATE_FILE_BYTES,
        MAX_CANDIDATE_BYTES - copiedBytes,
      );
      const content = readRepositoryFile(rootHandle, relativePath, byteLimit);
      copiedBytes += content.length;
      const destination = join(tempRoot, ...parts);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      // Source modes are normalized to regular 100644 files for this test-only
      // candidate; all project commands invoke scripts through node/python/npm.
      await writeFile(destination, content, { mode: 0o600, flag: 'wx' });
    }
  } finally {
    native.close(rootHandle);
  }

  const localImage = process.env.AIDLC_LOCAL_CI_IMAGE;
  if (localColima) {
    if (
      process.env.AIDLC_GITHUB_LIVE_ACCEPTED === 'true' ||
      process.env.AIDLC_GITHUB_APP_ID ||
      process.env.AIDLC_GITHUB_INSTALLATION_TOKEN
    ) {
      throw new Error(
        'Local acceptance must run with production GitHub dispatch disabled and no App credentials in the environment',
      );
    }
    if (
      !localImage ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u.test(localImage) ||
      !/^sha256:[a-f0-9]{64}$/u.test(
        process.env.AIDLC_LOCAL_CI_IMAGE_DIGEST ?? '',
      )
    ) {
      throw new Error(
        'Set AIDLC_LOCAL_CI_IMAGE and the exact AIDLC_LOCAL_CI_IMAGE_DIGEST from trusted runtime provisioning',
      );
    }
    await writeFile(
      join(tempRoot, 'Dockerfile'),
      `FROM ${localImage}\nCMD ["node", "-e", "setInterval(() => {}, 60000)"]\n`,
      { mode: 0o600, flag: 'wx' },
    );
  }

  const snapshot = await snapshotCandidate(tempRoot);
  let scannerVersion;
  if (localColima || process.argv.includes('--scan-only')) {
    const image = process.env.AIDLC_LOCAL_CI_IMAGE;
    const imageDigest = process.env.AIDLC_LOCAL_CI_IMAGE_DIGEST;
    if (!image || !/^sha256:[a-f0-9]{64}$/u.test(imageDigest ?? '')) {
      throw new Error(
        'Candidate scanning requires the pinned local Gitleaks runtime; configure AIDLC_LOCAL_CI_IMAGE and AIDLC_LOCAL_CI_IMAGE_DIGEST',
      );
    }
    await scanWithPinnedLocalRuntime(snapshot, image, imageDigest);
    scannerVersion = '8.30.1 (pinned local runtime)';
  } else {
    const gitleaks = trustedGitleaksPath(process.env.PATH);
    scannerVersion = execFileSync(gitleaks, ['version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {},
    }).trim();
    if (scannerVersion !== '8.30.1') {
      throw new Error(
        `Candidate secret scan requires trusted Gitleaks 8.30.1, got ${scannerVersion}`,
      );
    }
    const secretScan = spawnSync(
      gitleaks,
      [
        'dir',
        '--redact=100',
        '--no-banner',
        '--ignore-gitleaks-allow',
        '--gitleaks-ignore-path=/dev/null',
        `--config=${join(repositoryRoot, 'runtime/local-ci/gitleaks.toml')}`,
        tempRoot,
      ],
      {
        encoding: 'utf8',
        stdio: 'ignore',
        timeout: 60_000,
        env: {},
      },
    );
    if (secretScan.error || secretScan.status !== 0) {
      throw new Error(
        'Candidate secret scan did not pass; no live CI dispatch was attempted',
      );
    }
  }
  if (scanOnly) {
    console.log(
      JSON.stringify(
        {
          scanOnly: true,
          gitleaksVersion: scannerVersion,
          candidateDigest: snapshot.digest,
          candidateFiles: snapshot.files.length,
          candidateBytes: snapshot.totalBytes,
          candidatePaths: snapshot.files.map((file) => file.path),
          liveDispatch: false,
        },
        null,
        2,
      ),
    );
  } else if (localColima) {
    const image = process.env.AIDLC_LOCAL_CI_IMAGE;
    const imageDigest = process.env.AIDLC_LOCAL_CI_IMAGE_DIGEST;
    if (!image || !/^sha256:[a-f0-9]{64}$/u.test(imageDigest ?? '')) {
      throw new Error(
        'Set AIDLC_LOCAL_CI_IMAGE and the exact AIDLC_LOCAL_CI_IMAGE_DIGEST from trusted runtime provisioning',
      );
    }
    const workspaceParent = await mkdtemp(
      join(dirname(repositoryRoot), '.aidlc-local-ci-work-'),
    );
    const memoryBytes = 2_500 * 1024 * 1024;
    const temporaryBytes = 1_024 * 1024 * 1024;
    const provider = await DockerIsolationProvider.open({
      sourceRoot: repositoryRoot,
      workspaceParent,
      image,
      imageDigest,
      workerCommand: ['node', '-e', 'process.exit(0)'],
      memoryBytes,
      cpuCount: 1.5,
      processLimit: 512,
      timeoutMs: 25 * 60_000,
      temporaryBytes,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    try {
      await provider.verifyLocalCiRuntime();
      const configurationDigest = provider.localCiConfigurationDigest;
      const broker = new LocalDockerCiBroker(provider);
      const brief = 'Synthetic local CI acceptance; no model or research task';
      const manifest = {
        version: 1,
        studyId: `m3-local-acceptance-${Date.now()}`,
        seed: randomUUID(),
        repetitions: 1,
        groups: ['A', 'B', 'C'],
        developmentCi: {
          provider: 'local-docker',
          pipelineVersion: CI_PIPELINE_VERSION,
          configurationDigest,
        },
        tasks: [
          {
            taskId: 'm3-local-acceptance',
            difficulty: 'synthetic-runtime-verification',
            starterRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
              cwd: repositoryRoot,
              encoding: 'utf8',
            }).trim(),
            briefDigest: createHash('sha256').update(brief).digest('hex'),
          },
        ],
        limits: {
          wallClockMs: 25 * 60_000,
          usage: { metric: 'calls', maximum: 1, enforcement: 'hard' },
        },
      };
      const schedule = createExperimentSchedule(manifest);
      const storeRoot = native.openRoot(tempRoot, false);
      const store = ExperimentStore.open(storeRoot);
      try {
        store.initialize(manifest, schedule);
        for (const run of schedule.runs) {
          await store.append({
            runId: run.runId,
            type: 'run-started',
            details: { group: run.group, treatment: 'synthetic-no-worker' },
          });
        }
        const service = new DevelopmentCiService(
          store,
          broker,
          Date.now,
          () => performance.now(),
          'local-docker',
          configurationDigest,
        );
        const request = (sequence) => ({
          version: 1,
          requestId: randomUUID(),
          sequence,
        });
        const groups = {};
        for (const group of ['B', 'C']) {
          const run = schedule.runs.find((item) => item.group === group);
          if (!run) throw new Error(`Schedule is missing Group ${group}`);
          groups[group] = await service.check({
            runId: run.runId,
            taskId: run.taskId,
            parentSha: run.starterRevision,
            timeoutMs: 25 * 60_000,
            request: request(1),
            candidate: snapshot,
          });
        }
        if (
          groups.B.status !== 'passed' ||
          groups.C.status !== 'passed' ||
          groups.B.candidateDigest !== snapshot.digest ||
          groups.C.candidateDigest !== snapshot.digest ||
          broker.configurationDigest !== configurationDigest
        ) {
          throw new Error(
            `Local B/C CI identity or equivalence check failed: ${JSON.stringify({ B: groups.B, C: groups.C, candidateDigest: snapshot.digest, brokerDigest: broker.configurationDigest })}`,
          );
        }

        const failingPath =
          'tests/local-ci-acceptance-intentional-failure.test.ts';
        const failingBytes = Buffer.from(
          "import { expect, it } from 'vitest'; it('is a failing acceptance fixture', () => expect(false).toBe(true));\n",
        );
        const failureFiles = [
          ...snapshot.files,
          {
            path: failingPath,
            mode: '100644',
            contentBase64: failingBytes.toString('base64'),
            sha256: createHash('sha256').update(failingBytes).digest('hex'),
          },
        ];
        const failedCandidate = CandidateSnapshotSchema.parse({
          version: 1,
          digest: digestCandidateFiles(failureFiles),
          totalBytes: snapshot.totalBytes + failingBytes.length,
          files: failureFiles,
        });
        const groupB = schedule.runs.find((item) => item.group === 'B');
        if (!groupB) throw new Error('Schedule is missing Group B');
        const failure = await service.check({
          runId: groupB.runId,
          taskId: groupB.taskId,
          parentSha: groupB.starterRevision,
          timeoutMs: 25 * 60_000,
          request: request(2),
          candidate: failedCandidate,
        });
        const recovery = await service.check({
          runId: groupB.runId,
          taskId: groupB.taskId,
          parentSha: groupB.starterRevision,
          timeoutMs: 25 * 60_000,
          request: request(3),
          candidate: snapshot,
        });
        if (failure.status !== 'failed' || recovery.status !== 'passed') {
          throw new Error('Local CI failure and recovery acceptance failed');
        }

        const groupC = schedule.runs.find((item) => item.group === 'C');
        if (!groupC) throw new Error('Schedule is missing Group C');
        const staging = await provider.stageCandidate(
          groupC.runId,
          snapshot,
          {
            dockerfile: 'Dockerfile',
            smokeCommand: [
              'node',
              '-e',
              'require("node:fs").writeFileSync("/tmp/aidlc-stage-smoke", "ok"); console.log("local-staging-smoke-ok")',
            ],
          },
          120_000,
        );
        if (staging.status !== 'passed' || !staging.cleanupSucceeded) {
          throw new Error(
            `Local staging acceptance failed: ${staging.message}`,
          );
        }
        const frozen = store.freezeCandidate(groupC.runId, snapshot, {
          group: 'C',
          developmentCi: {
            providerId: 'local-docker',
            configurationDigest,
            pipelineVersion: CI_PIPELINE_VERSION,
          },
          finalCi: groups.C,
          staging,
        });
        await store.append({
          runId: groupC.runId,
          type: 'artifact-frozen',
          details: frozen,
        });
        const events = await store.replay();
        const groupA = schedule.runs.find((item) => item.group === 'A');
        const groupAHasCi = events.some(
          (event) =>
            event.runId === groupA?.runId && event.type.startsWith('ci-'),
        );
        if (
          groupAHasCi ||
          frozen.digest !== snapshot.digest ||
          events.filter((event) => event.type === 'ci-passed').length < 3
        ) {
          throw new Error(
            'Treatment isolation or artifact integrity check failed',
          );
        }
        console.log(
          JSON.stringify(
            {
              localAcceptance: true,
              provider: 'local-docker',
              image,
              imageDigest,
              configurationDigest,
              candidateDigest: snapshot.digest,
              candidateFiles: snapshot.files.length,
              candidateBytes: snapshot.totalBytes,
              groups: {
                A: { ciEvents: 0, aiDlc: false },
                B: groups.B,
                C: groups.C,
              },
              intentionalFailure: failure.status,
              recovery: recovery.status,
              staging: {
                status: staging.status,
                elapsedMs: staging.elapsedMs,
                cleanupSucceeded: staging.cleanupSucceeded,
              },
              frozenArtifact: frozen,
              lifecycleEvents: events.length,
              githubDispatch: false,
              paidModels: false,
            },
            null,
            2,
          ),
        );
      } finally {
        store.close();
        native.close(storeRoot);
      }
    } finally {
      await rm(workspaceParent, { recursive: true, force: true });
    }
  } else {
    const broker = GitHubActionsBroker.fromAcceptanceEnvironment();
    if (!broker) {
      throw new Error(
        'Acceptance broker unavailable: configure the short-lived App environment and AIDLC_GITHUB_ACCEPTANCE_MODE=true; keep AIDLC_GITHUB_LIVE_ACCEPTED unset',
      );
    }
    const parentSha = await broker.trustedDefaultBranchSha();
    const results = [];
    for (const group of ['B', 'C']) {
      const runId = createHash('sha256')
        .update(`M3-live-CI-acceptance:${group}:${randomUUID()}`)
        .digest('hex');
      const result = await broker.execute({
        runId,
        taskId: 'm3-live-ci-acceptance',
        sequence: 1,
        attempt: 1,
        pipelineVersion: CI_PIPELINE_VERSION,
        parentSha,
        timeoutMs: 30 * 60_000,
        snapshot,
      });
      results.push({ group, ...result });
      if (
        result.status !== 'passed' ||
        result.candidateDigest !== snapshot.digest ||
        result.attempt !== 1 ||
        result.pipelineVersion !== CI_PIPELINE_VERSION ||
        result.workflowRevision !== parentSha
      ) {
        console.log(JSON.stringify(results, null, 2));
        process.exitCode = 1;
        break;
      }
    }
    console.log(
      JSON.stringify(
        {
          acceptanceOnly: true,
          productionDispatchEnabled: false,
          candidateDigest: snapshot.digest,
          candidateBytes: snapshot.totalBytes,
          pipelineVersion: CI_PIPELINE_VERSION,
          results,
        },
        null,
        2,
      ),
    );
  }
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
