import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCAL_CI_COMMANDS,
  LOCAL_CI_MOUNT_POLICY,
} from '../dist/experiment/docker-provider.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dependencyRoot = process.cwd();
const baseImage =
  'node:24.14.0-bookworm@sha256:5a593d74b632d1c6f816457477b6819760e13624455d587eef0fa418c8d0777b';
const imageTag = process.env.AIDLC_LOCAL_CI_IMAGE ?? 'aidlc-local-ci:node24-v1';
const context = mkdtempSync(join(tmpdir(), 'aidlc-local-ci-provision-'));

function docker(args) {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '',
      DOCKER_CONTEXT: process.env.DOCKER_CONTEXT ?? 'colima',
    },
    timeout: 30 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail = (
      `${result.stderr ?? ''}\n${result.stdout ?? ''}` ||
      result.error?.message ||
      'Docker failed'
    )
      .replace(/[\r\n\0]/gu, ' ')
      .slice(-4_000);
    throw new Error(`Trusted runtime provisioning failed: ${detail}`);
  }
  return result.stdout.trim();
}

try {
  if (process.platform !== 'darwin') {
    throw new Error(
      'This M3-A1 runtime provisioning is approved for macOS/Colima',
    );
  }
  const contextName = docker(['context', 'show']);
  if (contextName !== 'colima') {
    throw new Error(
      `Select the approved Colima Docker context (got ${contextName})`,
    );
  }
  const packageJson = join(dependencyRoot, 'package.json');
  const packageLock = join(dependencyRoot, 'package-lock.json');
  let lock;
  try {
    lock = readFileSync(packageLock);
    readFileSync(packageJson);
  } catch (error) {
    throw new Error(
      `Run this trusted provisioning command from a project checkout containing package.json and package-lock.json: ${error.message}`,
    );
  }
  const npmCacheLockDigest = createHash('sha256').update(lock).digest('hex');
  const gitleaksConfig = readFileSync(
    join(root, 'runtime/local-ci/gitleaks.toml'),
  );
  const semgrepRules = readFileSync(
    join(root, 'runtime/local-ci/semgrep-rules/security.yml'),
  );
  const securityInputs = JSON.parse(
    readFileSync(join(root, 'runtime/local-ci/security-inputs.json'), 'utf8'),
  );
  const gitleaksConfigDigest = createHash('sha256')
    .update(gitleaksConfig)
    .digest('hex');
  const semgrepRulesDigest = createHash('sha256')
    .update('security.yml\0')
    .update(semgrepRules)
    .digest('hex');
  const securityInputsAge =
    Date.now() - Date.parse(securityInputs.securityInputsUpdatedAt);
  if (
    securityInputs.version !== 1 ||
    securityInputs.gitleaksVersion !== '8.30.1' ||
    securityInputs.semgrepVersion !== '1.186.0' ||
    securityInputs.gitleaksConfigDigest !== gitleaksConfigDigest ||
    securityInputs.semgrepRulesDigest !== semgrepRulesDigest ||
    !Number.isFinite(securityInputsAge) ||
    securityInputsAge < 0 ||
    securityInputsAge > 30 * 24 * 60 * 60 * 1_000
  ) {
    throw new Error(
      'Trusted scanner metadata is stale or does not match the scanner inputs',
    );
  }
  const runtimeManifest = {
    version: 1,
    profile: 'aidlc-local-ci-v1',
    nodeMajor: 24,
    pythonMajor: 3,
    npmCacheLockDigest,
    gitleaksVersion: '8.30.1',
    semgrepVersion: '1.186.0',
    gitleaksConfigDigest,
    semgrepRulesDigest,
    securityInputsUpdatedAt: securityInputs.securityInputsUpdatedAt,
    baseImage,
  };
  mkdirSync(join(context, 'runtime/local-ci/semgrep-rules'), {
    recursive: true,
    mode: 0o700,
  });
  mkdirSync(join(context, 'runtime/local-ci/empty-ignore'), {
    recursive: true,
    mode: 0o700,
  });
  for (const path of [
    'runtime/local-ci/Dockerfile',
    'runtime/local-ci/install-gitleaks.mjs',
    'runtime/local-ci/gitleaks.toml',
    'runtime/local-ci/semgrep-rules/security.yml',
    'runtime/local-ci/empty-ignore/.keep',
  ]) {
    const destination = join(context, path);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    copyFileSync(join(root, path), destination);
  }
  copyFileSync(packageJson, join(context, 'package.json'));
  copyFileSync(packageLock, join(context, 'package-lock.json'));
  writeFileSync(
    join(context, 'runtime/local-ci/runtime-manifest.json'),
    `${JSON.stringify(runtimeManifest, null, 2)}\n`,
    { mode: 0o600, flag: 'wx' },
  );
  docker([
    'build',
    '--pull=false',
    '--network=default',
    '--build-arg',
    `BASE_IMAGE=${baseImage}`,
    '--tag',
    imageTag,
    '--file',
    join(context, 'runtime/local-ci/Dockerfile'),
    context,
  ]);
  const imageId = docker(['image', 'inspect', '--format', '{{.Id}}', imageTag]);
  if (!/^sha256:[a-f0-9]{64}$/u.test(imageId)) {
    throw new Error('Docker did not return a valid local image identity');
  }
  const limits = {
    memoryBytes: 2_500 * 1024 * 1024,
    cpuCount: 1.5,
    processLimit: 512,
    temporaryBytes: 1_024 * 1024 * 1024,
    maxOutputBytes: 8 * 1024 * 1024,
  };
  const configurationDigest = createHash('sha256')
    .update(
      JSON.stringify({
        version: 'm3-ci-v1',
        image: imageTag,
        imageDigest: imageId,
        commands: LOCAL_CI_COMMANDS,
        limits,
        mountPolicy: LOCAL_CI_MOUNT_POLICY,
      }),
    )
    .digest('hex');
  console.log(
    JSON.stringify(
      {
        image: imageTag,
        imageDigest: imageId,
        configurationDigest,
        limits,
        baseImage,
        runtimeManifest,
        candidateExecutionNetwork: 'none',
        provisioningNetwork: 'enabled for pinned tool/dependency acquisition',
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(context, { recursive: true, force: true });
}
