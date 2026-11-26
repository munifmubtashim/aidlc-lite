import { createHash, randomUUID } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  rename,
  writeFile,
} from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, relative, sep, join } from 'node:path';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import {
  CiFeedbackSchema,
  CandidateSnapshotSchema,
  WorkerCiRequestSchema,
  type CandidateSnapshot,
  type WorkerCiRequest,
} from './ci-contract.js';
import {
  digestCandidateFiles,
  snapshotCandidate as snapshotWorkspaceCandidate,
} from './candidate.js';
import {
  issueWorkerSession,
  issueWorkspaceHandle,
  type IsolatedWorkspace,
  type WorkerDispatchRequest,
  type WorkerExecutionResult,
  type WorkerCollectOptions,
  type WorkerIsolationProvider,
  type WorkerSession,
  type WorkspaceRequest,
} from './workspace.js';
import {
  materializeCandidate,
  newStagingImageTag,
  validateOfflineDockerfile,
  type StagingResult,
} from './staging.js';
import type { TaskStagingConfig } from './manifest.js';

const execFile = promisify(execFileCallback);
const MAX_TASK_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const IMAGE_DIGEST = /^.+@sha256:[a-f0-9]{64}$/u;
const REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const LOCAL_GITLEAKS_VERSION = '8.30.1';
const LOCAL_SEMGREP_VERSION = '1.186.0';

export interface DockerProviderConfig {
  readonly sourceRoot: string;
  readonly workspaceParent: string;
  readonly image: string;
  /** Optional local config digest when image is a locally built mutable tag. */
  readonly imageDigest?: `sha256:${string}`;
  readonly workerCommand: readonly string[];
  readonly memoryBytes: number;
  readonly cpuCount: number;
  readonly processLimit: number;
  readonly timeoutMs: number;
  readonly temporaryBytes: number;
  readonly maxOutputBytes?: number;
}

export interface LocalCiRunResult {
  readonly status: 'passed' | 'failed' | 'timed-out';
  readonly elapsedMs: number;
  readonly message: string;
  readonly cleanupSucceeded: boolean;
}

export const LOCAL_CI_COMMANDS: readonly (readonly string[])[] = [
  [
    '/bin/sh',
    '-c',
    'cp -R /opt/aidlc/npm-cache /workspace/.aidlc-ci-cache && npm ci --offline --cache=/workspace/.aidlc-ci-cache --nodedir=/usr/local',
  ],
  ['node', 'scripts/build-native.mjs'],
  [
    'bash',
    '-n',
    'scripts/check-environment.sh',
    'scripts/install.sh',
    'scripts/dev-check.sh',
    'scripts/provision-local-ci-runtime.sh',
  ],
  [
    'node',
    'node_modules/typescript/bin/tsc',
    '--noEmit',
    '-p',
    'tsconfig.json',
  ],
  ['node', 'node_modules/eslint/bin/eslint.js', '.'],
  [
    'node',
    'node_modules/prettier/bin/prettier.cjs',
    '--check',
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
    '.claude/**/*.md',
    'docs/**/*.md',
    'src/**/*.ts',
    'tests/**/*.ts',
    'scripts/**/*.mjs',
    'runtime/**/*.mjs',
    'runtime/**/*.mts',
    'package.json',
    'tsconfig.json',
    'tsconfig.build.json',
    'eslint.config.js',
    '.prettierrc.json',
  ],
  ['node', 'node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
  ['node', 'node_modules/vitest/vitest.mjs', 'run', 'tests'],
  [
    '/bin/sh',
    '-c',
    `find /workspace -mindepth 1 -delete && cp -a /input/. /workspace/ && find /workspace -type f \\( -name '.gitleaksignore' -o -name '.semgrepignore' -o -name '.gitignore' -o -name '.gitleaks.toml' -o -name '.semgrep.yml' -o -name '.semgrep.yaml' \\) -exec sh -c 'mv "$1" "$1.aidlc-ci-input"' _ {} \\;`,
  ],
  [
    'gitleaks',
    'dir',
    '--no-banner',
    '--redact',
    '--ignore-gitleaks-allow',
    '--gitleaks-ignore-path=/opt/aidlc/empty-ignore',
    '--config=/opt/aidlc/gitleaks.toml',
    '.',
  ],
  [
    'semgrep',
    'scan',
    '--config=/opt/aidlc/semgrep-rules',
    '--metrics=off',
    '--error',
    '.',
  ],
];
export const LOCAL_CI_MOUNT_POLICY = Object.freeze({
  workspace: 'exec,rw,nosuid,nodev,uid=1000,gid=1000,mode=0700',
  temporary: 'rw,noexec,nosuid',
});
const LOCAL_SECURITY_INPUT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

export function validateLocalCiRuntimeManifest(
  input: unknown,
  runtimeProfile: string,
  now = Date.now(),
): string {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Local CI runtime manifest is missing or malformed');
  }
  const manifest = input as Record<string, unknown>;
  const updatedAt = manifest.securityInputsUpdatedAt;
  const npmCacheLockDigest = manifest.npmCacheLockDigest;
  const parsedTime =
    typeof updatedAt === 'string' ? Date.parse(updatedAt) : Number.NaN;
  const validDigest = (value: unknown): value is string =>
    typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  if (
    manifest.version !== 1 ||
    manifest.profile !== runtimeProfile ||
    manifest.nodeMajor !== 24 ||
    manifest.pythonMajor !== 3 ||
    typeof npmCacheLockDigest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(npmCacheLockDigest) ||
    manifest.gitleaksVersion !== LOCAL_GITLEAKS_VERSION ||
    manifest.semgrepVersion !== LOCAL_SEMGREP_VERSION ||
    !validDigest(manifest.gitleaksConfigDigest) ||
    !validDigest(manifest.semgrepRulesDigest) ||
    typeof manifest.baseImage !== 'string' ||
    !IMAGE_DIGEST.test(manifest.baseImage) ||
    !Number.isFinite(parsedTime) ||
    parsedTime > now ||
    now - parsedTime > LOCAL_SECURITY_INPUT_MAX_AGE_MS
  ) {
    throw new Error(
      'Local CI runtime or offline security-input provenance is invalid or stale',
    );
  }
  return npmCacheLockDigest;
}

interface WorkspaceRecord {
  readonly root: string;
  readonly request: WorkspaceRequest;
  containerId?: string;
  taskRoot?: string;
  feedbackRoot?: string;
  ciAssigned?: boolean;
  ciLastSequence?: number;
  ciLastRequestId?: string;
  startedAt?: string;
  startedMonotonic?: number;
}

interface SessionRecord {
  readonly workspaceId: string;
  readonly record: WorkspaceRecord;
}

interface ContainerConfig {
  readonly Id: string;
  readonly Image: string;
  readonly Config: {
    readonly Image: string;
    readonly User: string;
    readonly Labels?: Readonly<Record<string, string>> | null;
    readonly Env?: readonly string[] | null;
  };
  readonly HostConfig: {
    readonly NetworkMode: string;
    readonly ReadonlyRootfs: boolean;
    readonly CapDrop: readonly string[];
    readonly CapAdd?: readonly string[] | null;
    readonly SecurityOpt: readonly string[];
    readonly PidsLimit: number;
    readonly Memory: number;
    readonly MemorySwap: number;
    readonly NanoCpus: number;
    readonly ShmSize: number;
    readonly Tmpfs: Readonly<Record<string, string>> | null;
    readonly Privileged: boolean;
    readonly PidMode: string;
    readonly IpcMode: string;
    readonly Devices?: readonly unknown[] | null;
    readonly DeviceRequests?: readonly unknown[] | null;
    readonly PortBindings?: Readonly<
      Record<string, readonly unknown[] | null>
    > | null;
  };
  readonly Mounts: readonly {
    readonly Destination: string;
    readonly Source: string;
    readonly RW: boolean;
    readonly Type: string;
  }[];
}

function assertConfig(config: DockerProviderConfig): void {
  if (
    (!IMAGE_DIGEST.test(config.image) &&
      (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u.test(config.image) ||
        !/^sha256:[a-f0-9]{64}$/u.test(config.imageDigest ?? ''))) ||
    config.workerCommand.length === 0 ||
    config.workerCommand.some(
      (part) => part.length === 0 || part.includes('\0'),
    ) ||
    !Number.isSafeInteger(config.memoryBytes) ||
    config.memoryBytes < 64 * 1024 * 1024 ||
    !Number.isFinite(config.cpuCount) ||
    config.cpuCount <= 0 ||
    !Number.isSafeInteger(config.processLimit) ||
    config.processLimit < 1 ||
    !Number.isSafeInteger(config.timeoutMs) ||
    config.timeoutMs < 1 ||
    !Number.isSafeInteger(config.temporaryBytes) ||
    config.temporaryBytes < 1 ||
    (config.maxOutputBytes !== undefined &&
      (!Number.isSafeInteger(config.maxOutputBytes) ||
        config.maxOutputBytes < 1024 ||
        config.maxOutputBytes > MAX_OUTPUT_BYTES))
  ) {
    throw new Error('Invalid Docker worker provider configuration');
  }
}

async function runFileCaptured(
  executable: string,
  args: readonly string[],
  options: { cwd?: string; timeout?: number; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFile(executable, [...args], {
    cwd: options.cwd,
    timeout: options.timeout ?? 30_000,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? homedir(),
      ...(process.env.DOCKER_CONTEXT
        ? { DOCKER_CONTEXT: process.env.DOCKER_CONTEXT }
        : {}),
    },
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

async function runFile(
  executable: string,
  args: readonly string[],
  options: { cwd?: string; timeout?: number; maxBuffer?: number } = {},
): Promise<string> {
  return (await runFileCaptured(executable, args, options)).stdout;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function remainingSafe(started: number, timeoutMs: number): number {
  return Math.floor(timeoutMs - (performance.now() - started));
}

function errorOutput(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const detail = error as Error & { stdout?: string; stderr?: string };
  return [detail.message, detail.stdout, detail.stderr]
    .filter((part): part is string => Boolean(part))
    .join(' ')
    .replace(/[\r\n\0]/gu, ' ')
    .slice(0, 3_000);
}

async function privateDirectory(path: string): Promise<string> {
  if (path.includes(','))
    throw new Error(
      'Docker workspace path contains an invalid mount character',
    );
  await mkdir(path, { recursive: true, mode: 0o700 });
  const resolved = await realpath(path);
  const info = await lstat(resolved);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0
  ) {
    throw new Error('Docker workspace parent must be a private directory');
  }
  if (process.getuid && info.uid !== process.getuid()) {
    throw new Error('Docker workspace parent must be researcher-owned');
  }
  return resolved;
}

async function makeTreeWritable(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(path, 0o777);
    for (const entry of await readdir(path))
      await makeTreeWritable(join(path, entry));
  } else if (info.isFile()) {
    await chmod(path, 0o666 | (info.mode & 0o111));
  } else {
    throw new Error('Starter contains an unsupported filesystem entry');
  }
}

async function archiveRevision(
  sourceRoot: string,
  revision: string,
  destination: string,
): Promise<void> {
  if (!REVISION.test(revision)) throw new Error('Invalid starter revision');
  const resolved = await runFile('git', ['rev-parse', `${revision}^{commit}`], {
    cwd: sourceRoot,
  });
  if (resolved.trim() !== revision)
    throw new Error('Starter revision is not canonical');
  const archive = await execFile('git', ['archive', '--format=tar', revision], {
    cwd: sourceRoot,
    encoding: 'buffer',
    maxBuffer: 128 * 1024 * 1024,
    timeout: 30_000,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? homedir(),
    },
  });
  const tarPath = join(destination, `.starter-${randomUUID()}.tar`);
  try {
    await writeFile(tarPath, archive.stdout, { mode: 0o600, flag: 'wx' });
    await runFile('tar', ['-xf', tarPath, '-C', destination], {
      timeout: 30_000,
    });
  } finally {
    await rm(tarPath, { force: true });
  }
}

function validateTask(
  request: WorkspaceRequest,
  input: WorkerDispatchRequest,
): Buffer {
  if (
    typeof input?.task?.brief !== 'string' ||
    !Array.isArray(input.task.files) ||
    input.task.files.length > 256 ||
    typeof input.instructions?.content !== 'string' ||
    typeof input.instructions.developmentCiAssigned !== 'boolean' ||
    input.task.brief.length > MAX_TASK_BYTES
  ) {
    throw new Error('Invalid authorized worker task payload');
  }
  if (
    input.task.taskId !== request.taskId ||
    input.task.briefDigest !== request.briefDigest
  ) {
    throw new Error('Worker task input does not match the scheduled task');
  }
  const brief = Buffer.from(input.task.brief, 'utf8');
  if (
    createHash('sha256').update(brief).digest('hex') !== request.briefDigest
  ) {
    throw new Error('Worker task brief digest does not match the schedule');
  }
  let total = brief.length;
  const seen = new Set<string>();
  for (const file of input.task.files) {
    const parts = file.path.split('/');
    if (
      file.path.length === 0 ||
      file.path.length > 512 ||
      file.contentBase64.length >
        Math.ceil(((MAX_TASK_BYTES - total) * 4) / 3) + 4 ||
      isAbsolute(file.path) ||
      file.path.includes('\\') ||
      parts.some(
        (part: string) => part === '' || part === '.' || part === '..',
      ) ||
      seen.has(file.path) ||
      !/^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/u.test(file.path) ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
        file.contentBase64,
      )
    ) {
      throw new Error('Invalid authorized task input file');
    }
    const bytes = Buffer.from(file.contentBase64, 'base64');
    if (bytes.toString('base64') !== file.contentBase64) {
      throw new Error('Invalid authorized task input encoding');
    }
    total += bytes.length;
    seen.add(file.path);
  }
  if (total > MAX_TASK_BYTES)
    throw new Error('Authorized task inputs exceed size limit');
  const serialized = Buffer.from(
    JSON.stringify({
      taskId: input.task.taskId,
      brief: input.task.brief,
      files: input.task.files,
      instructions: input.instructions.content,
      developmentCiAssigned: input.instructions.developmentCiAssigned,
    }) + '\n',
  );
  if (serialized.length > MAX_TASK_BYTES) {
    throw new Error('Authorized worker task payload exceeds size limit');
  }
  return serialized;
}

/** Docker provider; dispatch is enabled only after runtime and access probes pass. */
export class DockerIsolationProvider implements WorkerIsolationProvider {
  readonly id = 'docker-oci-v1';
  readonly dispatchEnabled = true;
  get runTimeoutMs(): number {
    return this.config.timeoutMs;
  }
  get localCiReady(): boolean {
    return this.localCiVerified;
  }
  get localCiConfigurationDigest(): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          version: 'm3-ci-v1',
          image: this.config.image,
          imageDigest: this.verifiedImageId ?? this.config.imageDigest ?? null,
          commands: LOCAL_CI_COMMANDS,
          limits: {
            memoryBytes: this.config.memoryBytes,
            cpuCount: this.config.cpuCount,
            processLimit: this.config.processLimit,
            temporaryBytes: this.config.temporaryBytes,
            maxOutputBytes: this.config.maxOutputBytes ?? MAX_OUTPUT_BYTES,
          },
          mountPolicy: LOCAL_CI_MOUNT_POLICY,
        }),
      )
      .digest('hex');
  }
  private readonly workspaces = new Map<string, WorkspaceRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly usedRunIds = new Set<string>();
  private localCiVerified = false;
  private localCiLockDigest: string | undefined;
  private verifiedImageId: string | undefined;

  private constructor(
    private readonly config: DockerProviderConfig,
    private readonly sourceRoot: string,
    private readonly workspaceParent: string,
  ) {}

  static async open(
    config: DockerProviderConfig,
  ): Promise<DockerIsolationProvider> {
    assertConfig(config);
    const sourceRoot = await realpath(config.sourceRoot);
    const workspaceParent = await privateDirectory(config.workspaceParent);
    if (inside(sourceRoot, workspaceParent)) {
      throw new Error(
        'Docker workspaces must be outside the starter repository',
      );
    }
    const provider = new DockerIsolationProvider(
      config,
      sourceRoot,
      workspaceParent,
    );
    await provider.verifyRuntime();
    await provider.verifyBoundary();
    return provider;
  }

  /** Verify immutable offline tools and security inputs before B/C dispatch. */
  async verifyLocalCiRuntime(): Promise<void> {
    const output = await runFile(
      'docker',
      [
        'run',
        '--rm',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt',
        'no-new-privileges=true',
        '--pids-limit',
        String(this.config.processLimit),
        '--memory',
        String(this.config.memoryBytes),
        '--memory-swap',
        String(this.config.memoryBytes),
        '--cpus',
        String(this.config.cpuCount),
        '--user',
        '1000:1000',
        '--tmpfs',
        '/tmp:rw,noexec,nosuid,nodev,size=33554432',
        '--env',
        'HOME=/tmp',
        '--env',
        'TMPDIR=/tmp',
        this.config.image,
        '/bin/sh',
        '-c',
        `node -e "const fs=require('node:fs'),p=require('node:path'),c=require('node:crypto');const root='/opt/aidlc/semgrep-rules';const files=[];function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const f=p.join(d,e.name);if(e.isDirectory())walk(f);else if(e.isFile())files.push(p.relative(root,f))}}walk(root);const h=c.createHash('sha256');for(const f of files.sort()){h.update(f+'\\0');h.update(fs.readFileSync(p.join(root,f)))}const m=JSON.parse(fs.readFileSync('/opt/aidlc/runtime-manifest.json','utf8'));m.actualGitleaksConfigDigest=c.createHash('sha256').update(fs.readFileSync('/opt/aidlc/gitleaks.toml')).digest('hex');m.actualSemgrepRulesDigest=h.digest('hex');console.log(JSON.stringify(m))" && node -e "if (!process.versions.node.startsWith('24.')) process.exit(1)" && python3 -c "import sys; assert sys.version_info.major == 3" && command -v cc >/dev/null && command -v c++ >/dev/null && command -v make >/dev/null && (test -r /usr/local/include/node/node_api.h || test -r /usr/include/node/node_api.h) && test -d /opt/aidlc/npm-cache && test -d /opt/aidlc/empty-ignore && gitleaks version | grep -F '${LOCAL_GITLEAKS_VERSION}' >/dev/null && command -v semgrep >/dev/null && /opt/aidlc/venv/bin/python -c "from importlib.metadata import version; assert version('semgrep') == '${LOCAL_SEMGREP_VERSION}'"`,
      ],
      { timeout: 60_000, maxBuffer: 16 * 1024 },
    );
    let manifest: unknown;
    try {
      manifest = JSON.parse(output) as unknown;
    } catch {
      throw new Error('Local CI runtime manifest is missing or malformed');
    }
    const npmCacheLockDigest = validateLocalCiRuntimeManifest(
      manifest,
      'aidlc-local-ci-v1',
    );
    const runtime = manifest as Record<string, unknown>;
    if (
      runtime.actualGitleaksConfigDigest !== runtime.gitleaksConfigDigest ||
      runtime.actualSemgrepRulesDigest !== runtime.semgrepRulesDigest
    ) {
      throw new Error('Local CI security inputs do not match their manifest');
    }
    this.localCiVerified = true;
    this.localCiLockDigest = npmCacheLockDigest;
  }

  async provision(request: WorkspaceRequest): Promise<IsolatedWorkspace> {
    if (
      !/^[a-f0-9]{64}$/u.test(request.scheduledRunId) ||
      !/^[a-z0-9][a-z0-9._-]*$/u.test(request.taskId) ||
      !/^[a-f0-9]{64}$/u.test(request.briefDigest)
    )
      throw new Error('Invalid workspace request');
    if (
      [...this.workspaces.values()].some(
        (record) => record.request.scheduledRunId === request.scheduledRunId,
      )
    ) {
      throw new Error('A workspace already exists for this scheduled run');
    }
    if (this.usedRunIds.has(request.scheduledRunId))
      throw new Error('Scheduled run workspace cannot be reused');
    const root = await mkdtemp(
      join(this.workspaceParent, `run-${request.scheduledRunId.slice(0, 12)}-`),
    );
    try {
      await chmod(root, 0o700);
      await archiveRevision(this.sourceRoot, request.starterRevision, root);
      await makeTreeWritable(root);
      const id = randomUUID();
      this.usedRunIds.add(request.scheduledRunId);
      this.workspaces.set(id, { root, request: Object.freeze({ ...request }) });
      return issueWorkspaceHandle(this.id, id);
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  async launch(
    workspace: IsolatedWorkspace,
    input: WorkerDispatchRequest,
  ): Promise<WorkerSession> {
    const record = this.requireWorkspace(workspace);
    if (record.containerId)
      throw new Error('Workspace has already been dispatched');
    const taskJson = validateTask(record.request, input);
    const taskRoot = await mkdtemp(join(this.workspaceParent, 'task-input-'));
    const taskPath = join(taskRoot, 'input.json');
    const ciAssigned = input.instructions.developmentCiAssigned;
    const feedbackRoot = ciAssigned ? join(taskRoot, 'ci-feedback') : undefined;
    const name = `aidlc-${randomUUID()}`;
    try {
      await chmod(taskRoot, 0o755);
      if (ciAssigned) await mkdir(feedbackRoot!, { mode: 0o755 });
      await writeFile(taskPath, taskJson, { mode: 0o444, flag: 'wx' });
      const args = this.containerArgs(
        record.root,
        taskPath,
        ciAssigned,
        feedbackRoot,
        name,
        record.request.scheduledRunId,
      );
      const containerId = (
        await runFile('docker', ['create', ...args], { timeout: 30_000 })
      ).trim();
      if (!/^[a-f0-9]{64}$/u.test(containerId))
        throw new Error('Docker returned an invalid container ID');
      const config = JSON.parse(
        await runFile('docker', ['inspect', containerId]),
      ) as ContainerConfig[];
      this.validateContainer(
        config[0],
        record.root,
        taskPath,
        record.request.scheduledRunId,
        ciAssigned,
        feedbackRoot,
      );
      record.containerId = containerId;
      record.taskRoot = taskRoot;
      if (feedbackRoot) record.feedbackRoot = feedbackRoot;
      record.ciAssigned = ciAssigned;
      record.ciLastSequence = 0;
      record.startedAt = new Date().toISOString();
      record.startedMonotonic = performance.now();
      await runFile('docker', ['start', containerId], { timeout: 30_000 });
      const id = randomUUID();
      this.sessions.set(id, { workspaceId: workspace.id, record });
      return issueWorkerSession(workspace.id, id);
    } catch (error) {
      await runFile('docker', ['rm', '-f', record.containerId ?? name]).catch(
        () => '',
      );
      await rm(taskRoot, { recursive: true, force: true });
      delete record.taskRoot;
      delete record.feedbackRoot;
      delete record.ciAssigned;
      delete record.ciLastSequence;
      delete record.ciLastRequestId;
      delete record.containerId;
      delete record.startedAt;
      delete record.startedMonotonic;
      throw error;
    }
  }

  async collect(
    session: WorkerSession,
    options?: WorkerCollectOptions,
  ): Promise<WorkerExecutionResult> {
    const sessionRecord = this.sessions.get(session.id);
    if (!sessionRecord || sessionRecord.workspaceId !== session.workspaceId) {
      throw new Error('Unknown or already collected worker session');
    }
    const record = sessionRecord.record;
    const containerId = record.containerId;
    if (
      !containerId ||
      !record.startedAt ||
      record.startedMonotonic === undefined
    ) {
      throw new Error('Worker session did not start');
    }
    if (record.ciAssigned && (!options || !record.feedbackRoot)) {
      throw new Error(
        'Assigned development CI requires a verified feedback handler',
      );
    }
    let workerFinished = false;
    let ciChannelFailure: string | null = null;
    const watcher = record.ciAssigned
      ? this.watchCiRequests(record, options!, () => workerFinished).catch(
          async (error: unknown) => {
            ciChannelFailure =
              error instanceof Error ? error.message : String(error);
            await runFile('docker', ['kill', containerId]).catch(() => '');
          },
        )
      : Promise.resolve();
    let timedOut = false;
    const remainingMs = Math.max(
      0,
      this.config.timeoutMs - (performance.now() - record.startedMonotonic),
    );
    const timer = setTimeout(() => {
      timedOut = true;
      void runFile('docker', ['kill', containerId]).catch(() => '');
    }, remainingMs);
    let exitCode: number | null = null;
    let signal: string | null = null;
    try {
      const result = await runFile('docker', ['wait', containerId], {
        timeout: Math.ceil(remainingMs + 5_000),
      });
      const parsed = Number(result.trim());
      if (Number.isInteger(parsed)) exitCode = parsed;
    } catch (error) {
      if (!timedOut) {
        signal = `wait-failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      clearTimeout(timer);
      workerFinished = true;
      await watcher;
    }
    const logs = await runFileCaptured('docker', ['logs', containerId], {
      timeout: 30_000,
      maxBuffer: this.config.maxOutputBytes ?? MAX_OUTPUT_BYTES,
    }).catch((error: unknown) => {
      signal ??= 'output-capture-failed';
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    });
    const finishedAt = new Date().toISOString();
    const result = Object.freeze({
      startedAt: record.startedAt,
      finishedAt,
      elapsedMs: Math.max(0, performance.now() - record.startedMonotonic),
      exitCode,
      signal:
        signal ??
        (ciChannelFailure ? `ci-channel-failed: ${ciChannelFailure}` : null),
      timedOut,
      stdout: logs.stdout,
      stderr: logs.stderr,
      usage: null,
    });
    this.sessions.delete(session.id);
    return result;
  }

  async stop(session: WorkerSession): Promise<void> {
    const active = this.sessions.get(session.id);
    if (
      !active ||
      active.workspaceId !== session.workspaceId ||
      !active.record.containerId
    ) {
      throw new Error('Unknown or completed worker session');
    }
    await runFile('docker', [
      'kill',
      '--signal=SIGTERM',
      active.record.containerId,
    ]);
  }

  async snapshotCandidate(
    workspace: IsolatedWorkspace,
  ): Promise<CandidateSnapshot> {
    const record = this.requireWorkspace(workspace);
    if (record.containerId) {
      const raw = await runFile('docker', ['inspect', record.containerId]);
      const [container] = JSON.parse(raw) as Array<{
        State?: { Running?: boolean; Paused?: boolean };
      }>;
      if (container?.State?.Running || container?.State?.Paused) {
        throw new Error('Candidate can only be frozen after its worker stops');
      }
    }
    return snapshotWorkspaceCandidate(record.root);
  }

  /** Execute the fixed local CI command list against an immutable snapshot. */
  async executeLocalCi(
    runId: string,
    snapshotInput: CandidateSnapshot,
    timeoutMs: number,
  ): Promise<LocalCiRunResult> {
    const snapshot = CandidateSnapshotSchema.parse(snapshotInput);
    if (
      !this.dispatchEnabled ||
      !this.localCiVerified ||
      !/^[a-f0-9]{64}$/u.test(runId) ||
      digestCandidateFiles(snapshot.files) !== snapshot.digest ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1
    ) {
      throw new Error('Local CI request identity or budget is invalid');
    }
    const started = performance.now();
    const remaining = (): number => {
      const value = Math.floor(timeoutMs - (performance.now() - started));
      if (value < 1) throw new Error('Local CI exceeded its run time budget');
      return value;
    };
    const root = await mkdtemp(
      join(this.workspaceParent, `ci-${runId.slice(0, 12)}-`),
    );
    const workspace = join(root, 'candidate');
    const containerName = `aidlc-ci-${randomUUID()}`;
    let containerId: string | undefined;
    let containerCreateAttempted = false;
    let status: LocalCiRunResult['status'] = 'passed';
    let message = 'Trusted local pipeline passed';
    let cleanupSucceeded = true;
    try {
      await chmod(root, 0o700);
      await mkdir(workspace, { mode: 0o777 });
      const lockFile = snapshot.files.find(
        (file) => file.path === 'package-lock.json',
      );
      if (!lockFile || lockFile.sha256 !== this.localCiLockDigest) {
        throw new Error(
          'Candidate dependency lock does not match the verified offline cache',
        );
      }
      for (const file of snapshot.files) {
        const bytes = Buffer.from(file.contentBase64, 'base64');
        if (
          bytes.toString('base64') !== file.contentBase64 ||
          createHash('sha256').update(bytes).digest('hex') !== file.sha256
        ) {
          throw new Error(`Candidate snapshot integrity failed: ${file.path}`);
        }
        const path = join(workspace, ...file.path.split('/'));
        await mkdir(dirname(path), { recursive: true, mode: 0o777 });
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
        await chmod(path, file.mode === '100755' ? 0o777 : 0o666);
      }
      containerCreateAttempted = true;
      const created = (
        await runFile(
          'docker',
          [
            'create',
            '--name',
            containerName,
            '--label',
            `aidlc.scheduled-run=${runId}`,
            '--label',
            'aidlc.container-kind=ci',
            '--network',
            'none',
            '--read-only',
            '--cap-drop=ALL',
            '--security-opt',
            'no-new-privileges=true',
            '--pids-limit',
            String(this.config.processLimit),
            '--memory',
            String(this.config.memoryBytes),
            '--memory-swap',
            String(this.config.memoryBytes),
            '--cpus',
            String(this.config.cpuCount),
            '--shm-size',
            String(this.config.temporaryBytes),
            '--user',
            '1000:1000',
            '--mount',
            `type=bind,src=${workspace},dst=/input,readonly`,
            '--tmpfs',
            // Build/test dependencies include native Node addons, which must
            // be mmap'ed executable from this bounded, isolated workspace.
            `/workspace:${LOCAL_CI_MOUNT_POLICY.workspace},size=${this.config.temporaryBytes}`,
            '--tmpfs',
            `/tmp:${LOCAL_CI_MOUNT_POLICY.temporary},size=${this.config.temporaryBytes}`,
            '--workdir',
            '/workspace',
            '--env',
            'HOME=/tmp',
            '--env',
            'TMPDIR=/tmp',
            '--env',
            'npm_config_cache=/opt/aidlc/npm-cache',
            '--log-opt',
            `max-size=${Math.ceil((this.config.maxOutputBytes ?? MAX_OUTPUT_BYTES) / (1024 * 1024))}m`,
            '--log-opt',
            'max-file=1',
            this.config.image,
            '/bin/sh',
            '-c',
            'cp -a /input/. /workspace/ && exec node -e "setInterval(() => {}, 60000)"',
          ],
          { timeout: Math.min(30_000, remaining()) },
        )
      ).trim();
      if (!/^[a-f0-9]{64}$/u.test(created)) {
        throw new Error('Docker returned an invalid local CI container ID');
      }
      containerId = created;
      const inspected = JSON.parse(
        await runFile('docker', ['inspect', created]),
      ) as ContainerConfig[];
      this.validateLocalCiContainer(inspected[0], workspace, runId);
      await runFile('docker', ['start', created], {
        timeout: Math.min(30_000, remaining()),
      });
      const commands: readonly (readonly string[])[] = [
        [
          'node',
          '-e',
          "if (!process.versions.node.startsWith('24.')) process.exit(1)",
        ],
        [
          '/bin/sh',
          '-c',
          'test -d /opt/aidlc/npm-cache && test -f /opt/aidlc/gitleaks.toml && test -d /opt/aidlc/empty-ignore && test -d /opt/aidlc/semgrep-rules && command -v gitleaks >/dev/null && command -v semgrep >/dev/null',
        ],
        ...LOCAL_CI_COMMANDS,
      ];
      for (const command of commands) {
        try {
          await runFile(
            'docker',
            ['exec', '--workdir', '/workspace', created, ...command],
            {
              timeout: remaining(),
              maxBuffer: this.config.maxOutputBytes ?? MAX_OUTPUT_BYTES,
            },
          );
        } catch (error) {
          const timedOut =
            remainingSafe(started, timeoutMs) < 1 ||
            (error instanceof Error &&
              /timed out|ETIMEDOUT/iu.test(error.message));
          status = timedOut ? 'timed-out' : 'failed';
          message = errorOutput(error);
          break;
        }
      }
    } catch (error) {
      status = 'failed';
      message = (error instanceof Error ? error.message : String(error))
        .replace(/[\r\n\0]/gu, ' ')
        .slice(0, 3_000);
    } finally {
      if (containerId) {
        try {
          await runFile('docker', ['rm', '-f', containerName], {
            timeout: 30_000,
          });
        } catch {
          try {
            const leftover = await runFile('docker', [
              'inspect',
              containerName,
            ]);
            const [record] = JSON.parse(leftover) as ContainerConfig[];
            cleanupSucceeded = !(
              record?.Config.Labels?.['aidlc.scheduled-run'] === runId &&
              record.Config.Labels?.['aidlc.container-kind'] === 'ci' &&
              record.Config.Image === this.config.image
            );
          } catch (error) {
            if (!/no such (?:object|container)/iu.test(errorOutput(error))) {
              cleanupSucceeded = false;
            }
          }
        }
      } else if (containerCreateAttempted) {
        try {
          const leftover = await runFile('docker', ['inspect', containerName]);
          const [record] = JSON.parse(leftover) as ContainerConfig[];
          if (
            record?.Config.Labels?.['aidlc.scheduled-run'] === runId &&
            record.Config.Labels?.['aidlc.container-kind'] === 'ci' &&
            record.Config.Image === this.config.image
          ) {
            try {
              await runFile('docker', ['rm', '-f', containerName], {
                timeout: 30_000,
              });
            } catch {
              cleanupSucceeded = false;
            }
          }
        } catch (inspectError) {
          if (
            !/no such (?:object|container)/iu.test(errorOutput(inspectError))
          ) {
            cleanupSucceeded = false;
          }
        }
      }
      try {
        await rm(root, { recursive: true, force: true });
      } catch {
        cleanupSucceeded = false;
      }
      if (!cleanupSucceeded && status === 'passed') {
        status = 'failed';
        message = 'Local CI cleanup failed';
      }
    }
    return Object.freeze({
      status,
      elapsedMs: Math.max(0, performance.now() - started),
      message,
      cleanupSucceeded,
    });
  }

  async stageCandidate(
    runId: string,
    snapshot: CandidateSnapshot,
    staging: TaskStagingConfig,
    timeoutMs: number,
  ): Promise<StagingResult> {
    if (
      !this.dispatchEnabled ||
      !/^[a-f0-9]{64}$/u.test(runId) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1
    ) {
      throw new Error('Isolated staging is not available for this run');
    }
    const startedAt = new Date().toISOString();
    const startedMonotonic = performance.now();
    const remainingMs = (): number => {
      const remaining = Math.floor(
        timeoutMs - (performance.now() - startedMonotonic),
      );
      if (remaining < 1)
        throw new Error('Staging exceeded the run time budget');
      return remaining;
    };
    const root = await mkdtemp(
      join(this.workspaceParent, `stage-${runId.slice(0, 12)}-`),
    );
    await chmod(root, 0o700);
    const image = newStagingImageTag(runId, snapshot.digest);
    const container = `aidlc-stage-${randomUUID()}`;
    let imageBuilt = false;
    let containerCreated = false;
    let smokeExitCode: number | null = null;
    let message = 'Isolated staging smoke checks passed';
    let failed = false;
    let cleanupSucceeded = true;
    try {
      const materialized = await materializeCandidate(snapshot, root, staging);
      validateOfflineDockerfile(
        await readFile(materialized.dockerfile, 'utf8'),
        this.config.image,
        Boolean(this.config.imageDigest),
      );
      await this.assertPinnedImageStillPresent();
      await runFile(
        'docker',
        [
          'build',
          '--network=none',
          '--pull=false',
          '--memory',
          String(this.config.memoryBytes),
          '--memory-swap',
          String(this.config.memoryBytes),
          '--cpuset-cpus',
          '0',
          '--file',
          materialized.dockerfile,
          '--tag',
          image,
          materialized.root,
        ],
        { timeout: remainingMs(), maxBuffer: 8 * 1024 * 1024 },
      );
      imageBuilt = true;
      const created = (
        await runFile(
          'docker',
          [
            'create',
            '--name',
            container,
            '--label',
            `aidlc.staging-run=${runId}`,
            '--network',
            'none',
            '--read-only',
            '--cap-drop=ALL',
            '--security-opt',
            'no-new-privileges=true',
            '--pids-limit',
            String(this.config.processLimit),
            '--memory',
            String(this.config.memoryBytes),
            '--memory-swap',
            String(this.config.memoryBytes),
            '--cpus',
            String(this.config.cpuCount),
            '--shm-size',
            String(this.config.temporaryBytes),
            '--user',
            '1000:1000',
            '--tmpfs',
            `/tmp:rw,noexec,nosuid,size=${this.config.temporaryBytes}`,
            image,
          ],
          { timeout: Math.min(30_000, remainingMs()) },
        )
      ).trim();
      if (!/^[a-f0-9]{64}$/u.test(created)) {
        throw new Error('Docker returned an invalid staging container ID');
      }
      containerCreated = true;
      const inspected = JSON.parse(
        await runFile('docker', ['inspect', created]),
      ) as ContainerConfig[];
      this.validateStagingContainer(inspected[0], image, runId);
      await runFile('docker', ['start', created], {
        timeout: Math.min(30_000, remainingMs()),
      });
      await runFile('docker', ['exec', created, ...staging.smokeCommand], {
        timeout: remainingMs(),
        maxBuffer: this.config.maxOutputBytes ?? MAX_OUTPUT_BYTES,
      });
      smokeExitCode = 0;
    } catch (error) {
      failed = true;
      message =
        error instanceof Error
          ? error.message.replace(/[\r\n\0]/gu, ' ').slice(0, 1_000)
          : 'Isolated staging failed';
    } finally {
      if (containerCreated) {
        await runFile('docker', ['rm', '-f', container], {
          timeout: 30_000,
        }).catch(() => {
          cleanupSucceeded = false;
        });
      }
      if (imageBuilt) {
        await runFile('docker', ['image', 'rm', image], {
          timeout: 30_000,
        }).catch(() => {
          cleanupSucceeded = false;
        });
      }
      await rm(root, { recursive: true, force: true }).catch(() => {
        cleanupSucceeded = false;
      });
      if (!cleanupSucceeded) {
        failed = true;
        message = `${message}; staging cleanup failed`;
      }
    }
    const finishedAt = new Date().toISOString();
    return Object.freeze({
      status: failed ? 'failed' : 'passed',
      startedAt,
      finishedAt,
      elapsedMs: Math.max(0, performance.now() - startedMonotonic),
      candidateDigest: snapshot.digest,
      imageTag: image,
      smokeCommand: Object.freeze([...staging.smokeCommand]),
      smokeExitCode,
      cleanupSucceeded,
      message,
    });
  }

  private async watchCiRequests(
    record: WorkspaceRecord,
    options: WorkerCollectOptions,
    workerFinished: () => boolean,
  ): Promise<void> {
    if (!record.containerId || !record.feedbackRoot) {
      throw new Error('Worker CI channel was not provisioned');
    }
    while (!workerFinished()) {
      const path = join(record.root, '.experiment-ci-request.json');
      let request: WorkerCiRequest | null = null;
      try {
        const file = await open(
          path,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
        );
        try {
          const info = await file.stat();
          if (!info.isFile() || info.size > 4_096) {
            throw new Error('Worker CI request is not a bounded regular file');
          }
          const text = await file.readFile({ encoding: 'utf8' });
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch (error) {
            throw new Error('Worker CI request is invalid JSON', {
              cause: error,
            });
          }
          request = WorkerCiRequestSchema.parse(parsed);
        } finally {
          await file.close();
        }
      } catch (error) {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT'
        )) {
          throw error;
        }
      }

      if (request) {
        const last = record.ciLastSequence ?? 0;
        if (
          request.sequence === last &&
          request.requestId === record.ciLastRequestId
        ) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        if (request.sequence !== last + 1) {
          throw new Error('Worker CI request sequence is not contiguous');
        }
        record.ciLastSequence = request.sequence;
        record.ciLastRequestId = request.requestId;
        await runFile('docker', ['pause', record.containerId], {
          timeout: 10_000,
        });
        let candidate;
        try {
          candidate = await snapshotWorkspaceCandidate(record.root);
        } finally {
          await runFile('docker', ['unpause', record.containerId], {
            timeout: 10_000,
          });
        }
        const feedback = CiFeedbackSchema.parse(
          await options.onCiRequest(request, candidate),
        );
        if (
          feedback.requestId !== request.requestId ||
          feedback.sequence !== request.sequence ||
          feedback.candidateDigest !== candidate.digest
        ) {
          throw new Error('CI feedback identity does not match its request');
        }
        const temporary = join(
          record.feedbackRoot,
          `.latest-${randomUUID()}.tmp`,
        );
        try {
          await writeFile(temporary, `${JSON.stringify(feedback)}\n`, {
            mode: 0o444,
            flag: 'wx',
          });
          await rename(temporary, join(record.feedbackRoot, 'latest.json'));
        } finally {
          await rm(temporary, { force: true });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  async recoverInterruptedRuns(runIds: readonly string[]): Promise<void> {
    for (const runId of runIds) {
      if (!/^[a-f0-9]{64}$/u.test(runId))
        throw new Error('Invalid interrupted run ID');
      const containers = (
        await runFile('docker', [
          'ps',
          '-aq',
          '--filter',
          `label=aidlc.scheduled-run=${runId}`,
        ])
      )
        .trim()
        .split('\n')
        .filter(Boolean);
      for (const containerId of containers) {
        const raw = await runFile('docker', ['inspect', containerId]);
        const [container] = JSON.parse(raw) as ContainerConfig[];
        if (container?.Config.Labels?.['aidlc.scheduled-run'] !== runId) {
          throw new Error(
            'Docker returned a container with an unexpected run label',
          );
        }
        const kind = container.Config.Labels?.['aidlc.container-kind'];
        if (kind === 'ci') {
          const inputMount = container.Mounts.find(
            (mount) => mount.Destination === '/input',
          );
          const ciRoot = inputMount?.Source ? dirname(inputMount.Source) : '';
          if (
            !inputMount ||
            inputMount.Type !== 'bind' ||
            inputMount.RW ||
            basename(inputMount.Source) !== 'candidate' ||
            dirname(ciRoot) !== this.workspaceParent ||
            !basename(ciRoot).startsWith(`ci-${runId.slice(0, 12)}-`)
          ) {
            throw new Error(
              'Interrupted local CI mount is outside the private run root',
            );
          }
          await runFile('docker', [
            'kill',
            '--signal=SIGTERM',
            containerId,
          ]).catch(() => '');
          await runFile('docker', ['wait', containerId], {
            timeout: 5_000,
          }).catch(() => '');
          await runFile('docker', ['rm', '-f', containerId]);
          await rm(ciRoot, { recursive: true, force: true });
          continue;
        }
        if (kind !== 'worker') {
          throw new Error('Interrupted Docker container has an unknown kind');
        }
        const workspaceMount = container.Mounts.find(
          (mount) => mount.Destination === '/workspace',
        );
        const taskMount = container.Mounts.find(
          (mount) => mount.Destination === '/run/task.json',
        );
        if (
          !workspaceMount ||
          !taskMount ||
          dirname(workspaceMount.Source) !== this.workspaceParent ||
          !basename(workspaceMount.Source).startsWith(
            `run-${runId.slice(0, 12)}-`,
          ) ||
          dirname(dirname(taskMount.Source)) !== this.workspaceParent ||
          basename(dirname(taskMount.Source)).slice(0, 11) !== 'task-input-' ||
          basename(taskMount.Source) !== 'input.json'
        ) {
          throw new Error(
            'Interrupted Docker container mount paths are outside the private run root',
          );
        }
        await runFile('docker', [
          'kill',
          '--signal=SIGTERM',
          containerId,
        ]).catch(() => '');
        await runFile('docker', ['wait', containerId], {
          timeout: 5_000,
        }).catch(() => '');
        {
          const logs = await runFileCaptured('docker', ['logs', containerId], {
            timeout: 30_000,
            maxBuffer: this.config.maxOutputBytes ?? MAX_OUTPUT_BYTES,
          }).catch(() => ({
            stdout: '',
            stderr: '[worker output unavailable during recovery]\n',
          }));
          await writeFile(
            join(workspaceMount.Source, `worker-recovery-${randomUUID()}.log`),
            `${logs.stdout}${logs.stderr ? `\n[stderr]\n${logs.stderr}` : ''}`,
            { mode: 0o600, flag: 'wx' },
          ).catch(() => undefined);
        }
        await runFile('docker', ['rm', '-f', containerId]);
        await rm(dirname(taskMount.Source), { recursive: true, force: true });
      }
    }
  }

  async release(workspace: IsolatedWorkspace): Promise<void> {
    const record = this.requireWorkspace(workspace);
    if (record.containerId)
      await runFile('docker', ['rm', '-f', record.containerId]);
    if (record.taskRoot)
      await rm(record.taskRoot, { recursive: true, force: true });
    // Keep the workspace as the run artifact; its private parent prevents peer access.
    this.workspaces.delete(workspace.id);
    for (const [sessionId, session] of this.sessions) {
      if (session.workspaceId === workspace.id) this.sessions.delete(sessionId);
    }
  }

  private requireWorkspace(handle: IsolatedWorkspace): WorkspaceRecord {
    if (handle.providerId !== this.id)
      throw new Error('Workspace belongs to another provider');
    const record = this.workspaces.get(handle.id);
    if (!record) throw new Error('Unknown or released worker workspace');
    return record;
  }

  private async verifyRuntime(): Promise<void> {
    const contextName = (await runFile('docker', ['context', 'show'])).trim();
    const [info, imageIdentity, contextJson] = await Promise.all([
      runFile('docker', [
        'info',
        '--format',
        '{{json .SecurityOptions}}|{{.OSType}}|{{.OperatingSystem}}',
      ]),
      runFile('docker', [
        'image',
        'inspect',
        '--format',
        '{{json .RepoDigests}}|{{.Id}}',
        this.config.image,
      ]),
      runFile('docker', ['context', 'inspect', contextName]),
    ]);
    const [securityJson, osType, osName] = info.trim().split('|');
    const security = JSON.parse(securityJson ?? 'null') as string[] | null;
    const supportedHost =
      process.platform === 'darwin'
        ? ['colima', 'desktop-linux'].includes(contextName) &&
          osType === 'linux'
        : process.platform === 'linux' &&
          security?.some((item) => item.includes('rootless')) === true;
    if (!supportedHost || !security?.some((item) => item.includes('seccomp'))) {
      throw new Error(
        `Docker runtime does not satisfy the supported host isolation contract (${process.platform}, ${contextName}, ${osName ?? 'unknown OS'}, ${(security ?? []).join(',')})`,
      );
    }
    const contextEntry = (
      JSON.parse(contextJson) as Array<{
        Endpoints?: { docker?: { Host?: string } };
      }>
    )[0];
    const endpoint = contextEntry?.Endpoints?.docker?.Host ?? '';
    if (!endpoint.startsWith('unix://'))
      throw new Error('Docker must use a local Unix socket');
    if (
      process.platform === 'darwin' &&
      !endpoint.includes('.colima/') &&
      !endpoint.includes('.docker/run/')
    ) {
      throw new Error(
        'macOS Docker context is not a recognized local VM runtime',
      );
    }
    if (
      process.platform === 'linux' &&
      !endpoint.includes(`/run/user/${process.getuid?.() ?? -1}/`)
    ) {
      throw new Error(
        'Linux Docker socket is not in the researcher rootless runtime',
      );
    }
    const [repoDigestsText, imageId] = imageIdentity.trim().split('|');
    const repoDigests = JSON.parse(repoDigestsText ?? 'null') as
      string[] | null;
    const registryDigestMatches = repoDigests?.includes(this.config.image);
    const localIdMatches = this.config.imageDigest === imageId;
    if (
      (!registryDigestMatches && !localIdMatches) ||
      (this.config.imageDigest && this.config.imageDigest !== imageId)
    ) {
      throw new Error('Docker worker image identity is not pinned locally');
    }
    this.verifiedImageId = imageId;
  }

  private async assertPinnedImageStillPresent(): Promise<void> {
    const currentId = (
      await runFile('docker', [
        'image',
        'inspect',
        '--format',
        '{{.Id}}',
        this.config.image,
      ])
    ).trim();
    if (!this.verifiedImageId || currentId !== this.verifiedImageId) {
      throw new Error('Pinned local Docker image identity changed');
    }
  }

  private async verifyBoundary(): Promise<void> {
    const root = await mkdtemp(join(this.workspaceParent, 'probe-'));
    const workspace = join(root, 'workspace');
    const controller = join(root, 'controller');
    const sibling = join(root, 'sibling');
    const name = `aidlc-probe-${randomUUID()}`;
    await Promise.all([
      mkdir(workspace, { mode: 0o777 }),
      mkdir(controller, { mode: 0o700 }),
      mkdir(sibling, { mode: 0o700 }),
    ]);
    await Promise.all([
      writeFile(join(controller, 'sentinel'), 'controller-private', {
        mode: 0o600,
      }),
      writeFile(join(sibling, 'sentinel'), 'sibling-private', { mode: 0o600 }),
      chmod(workspace, 0o777),
    ]);
    const script = `import assert from 'node:assert/strict'; import {existsSync,writeFileSync} from 'node:fs'; import {networkInterfaces} from 'node:os'; writeFileSync('/workspace/write-probe','ok'); assert.equal(existsSync(process.env.CONTROLLER_SENTINEL),false); assert.equal(existsSync(process.env.SIBLING_SENTINEL),false); assert.equal(existsSync('/var/run/docker.sock'),false); assert.throws(()=>writeFileSync('/rootfs-probe','no')); assert.ok(Object.values(networkInterfaces()).flat().every(a=>!a||a.internal)); assert.equal(process.pid,1);`;
    try {
      const args = [
        'create',
        '--name',
        name,
        '--network',
        'none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt',
        'no-new-privileges=true',
        '--pids-limit',
        String(this.config.processLimit),
        '--memory',
        String(this.config.memoryBytes),
        '--memory-swap',
        String(this.config.memoryBytes),
        '--cpus',
        String(this.config.cpuCount),
        '--shm-size',
        String(this.config.temporaryBytes),
        '--user',
        '1000:1000',
        '--mount',
        `type=bind,src=${workspace},dst=/workspace`,
        '--workdir',
        '/workspace',
        '--env',
        `CONTROLLER_SENTINEL=${join(controller, 'sentinel')}`,
        '--env',
        `SIBLING_SENTINEL=${join(sibling, 'sentinel')}`,
        this.config.image,
        'node',
        '-e',
        script,
      ];
      const id = (await runFile('docker', args)).trim();
      if (!/^[a-f0-9]{64}$/u.test(id))
        throw new Error('Docker boundary probe did not create a container');
      const config = JSON.parse(
        await runFile('docker', ['inspect', id]),
      ) as ContainerConfig[];
      this.validateContainer(config[0], workspace, '');
      await runFile('docker', ['start', '-a', id], { timeout: 30_000 });
      const [hostController, hostSibling, written] = await Promise.all([
        readFile(join(controller, 'sentinel'), 'utf8'),
        readFile(join(sibling, 'sentinel'), 'utf8'),
        readFile(join(workspace, 'write-probe'), 'utf8'),
      ]);
      if (
        hostController !== 'controller-private' ||
        hostSibling !== 'sibling-private' ||
        written !== 'ok'
      ) {
        throw new Error('Docker workspace boundary probe failed');
      }
    } finally {
      await runFile('docker', ['rm', '-f', name]).catch(() => '');
      await rm(root, { recursive: true, force: true });
    }
  }

  private containerArgs(
    root: string,
    taskPath: string,
    ci: boolean,
    feedbackRoot: string | undefined,
    name: string,
    scheduledRunId: string,
  ): string[] {
    return [
      '--name',
      name,
      '--label',
      `aidlc.scheduled-run=${scheduledRunId}`,
      '--label',
      'aidlc.container-kind=worker',
      '--network',
      'none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt',
      'no-new-privileges=true',
      '--pids-limit',
      String(this.config.processLimit),
      '--memory',
      String(this.config.memoryBytes),
      '--memory-swap',
      String(this.config.memoryBytes),
      '--cpus',
      String(this.config.cpuCount),
      '--shm-size',
      String(this.config.temporaryBytes),
      '--user',
      '1000:1000',
      '--tmpfs',
      `/tmp:rw,noexec,nosuid,size=${this.config.temporaryBytes}`,
      '--mount',
      `type=bind,src=${root},dst=/workspace`,
      '--mount',
      `type=bind,src=${taskPath},dst=/run/task.json,readonly`,
      ...(ci && feedbackRoot
        ? [
            '--mount',
            `type=bind,src=${feedbackRoot},dst=/run/ci-feedback,readonly`,
          ]
        : []),
      '--workdir',
      '/workspace',
      '--env',
      'EXPERIMENT_TASK_INPUT=/run/task.json',
      '--env',
      `DEVELOPMENT_CI_ASSIGNED=${ci ? '1' : '0'}`,
      ...(ci
        ? [
            '--env',
            'EXPERIMENT_CI_REQUEST=/workspace/.experiment-ci-request.json',
            '--env',
            'EXPERIMENT_CI_FEEDBACK=/run/ci-feedback/latest.json',
          ]
        : []),
      '--log-opt',
      `max-size=${Math.ceil((this.config.maxOutputBytes ?? MAX_OUTPUT_BYTES) / (1024 * 1024))}m`,
      '--log-opt',
      'max-file=1',
      this.config.image,
      ...this.config.workerCommand,
    ];
  }

  private validateContainer(
    container: ContainerConfig | undefined,
    workspace: string,
    taskPath: string,
    scheduledRunId = '',
    ciAssigned = false,
    feedbackRoot?: string,
    temporaryFilesystem = Boolean(taskPath),
  ): void {
    if (!container)
      throw new Error('Docker did not return container configuration');
    const mounts = container.Mounts;
    const expected = new Map<
      string,
      { type: string; rw: boolean; source?: string }
    >([
      ['/workspace', { type: 'bind', rw: true, source: workspace }],
      ...(taskPath
        ? [
            [
              '/run/task.json',
              { type: 'bind', rw: false, source: taskPath },
            ] as const,
          ]
        : []),
      ...(ciAssigned && feedbackRoot
        ? [
            [
              '/run/ci-feedback',
              { type: 'bind', rw: false, source: feedbackRoot },
            ] as const,
          ]
        : []),
    ]);
    if (
      container.Config.Image !== this.config.image ||
      container.Image !== this.verifiedImageId ||
      container.Config.User !== '1000:1000' ||
      (container.Config.Env ?? []).some((value) =>
        /(?:secret|token|api[_-]?key|password|credential)/iu.test(
          value.split('=', 1)[0] ?? '',
        ),
      ) ||
      (scheduledRunId
        ? container.Config.Labels?.['aidlc.scheduled-run'] !== scheduledRunId
        : Boolean(container.Config.Labels?.['aidlc.scheduled-run'])) ||
      container.HostConfig.NetworkMode !== 'none' ||
      !container.HostConfig.ReadonlyRootfs ||
      !container.HostConfig.CapDrop.includes('ALL') ||
      (container.HostConfig.CapAdd ?? []).length !== 0 ||
      !container.HostConfig.SecurityOpt.some((value) =>
        value.includes('no-new-privileges'),
      ) ||
      container.HostConfig.PidsLimit !== this.config.processLimit ||
      container.HostConfig.Memory !== this.config.memoryBytes ||
      container.HostConfig.MemorySwap !== this.config.memoryBytes ||
      container.HostConfig.NanoCpus !==
        Math.round(this.config.cpuCount * 1_000_000_000) ||
      container.HostConfig.ShmSize !== this.config.temporaryBytes ||
      (temporaryFilesystem
        ? container.HostConfig.Tmpfs?.['/tmp'] !==
          `rw,noexec,nosuid,size=${this.config.temporaryBytes}`
        : Object.keys(container.HostConfig.Tmpfs ?? {}).length !== 0) ||
      container.HostConfig.Privileged ||
      container.HostConfig.PidMode !== '' ||
      container.HostConfig.IpcMode !== 'private' ||
      (container.HostConfig.Devices ?? []).length !== 0 ||
      (container.HostConfig.DeviceRequests ?? []).length !== 0 ||
      mounts.length !== expected.size ||
      mounts.some((mount) => {
        const rule = expected.get(mount.Destination);
        return (
          !rule ||
          mount.Type !== rule.type ||
          mount.RW !== rule.rw ||
          (rule.source !== undefined && mount.Source !== rule.source)
        );
      })
    ) {
      throw new Error(
        `Docker container configuration violated the isolation policy: ${JSON.stringify(
          {
            image: container.Config.Image,
            user: container.Config.User,
            hostConfig: container.HostConfig,
            mounts,
            expectedImage: this.config.image,
            expectedWorkspace: workspace,
            expectedTaskPath: taskPath,
          },
        )}`,
      );
    }
  }

  private validateLocalCiContainer(
    container: ContainerConfig | undefined,
    candidateRoot: string,
    runId: string,
  ): void {
    if (!container) throw new Error('Docker returned no local CI container');
    const mounts = new Map(
      container.Mounts.map((mount) => [mount.Destination, mount]),
    );
    const tmpfs = container.HostConfig.Tmpfs ?? {};
    const violations: string[] = [];
    const require = (condition: boolean, label: string): void => {
      if (!condition) violations.push(label);
    };
    require(container.Config.Image === this.config.image, 'image-reference');
    require(container.Image === this.verifiedImageId, 'image-id');
    require(container.Config.User === '1000:1000', 'user');
    require(container.Config.Labels?.['aidlc.scheduled-run'] ===
      runId, 'run-label');
    require(!(container.Config.Env ?? []).some((value) =>
      /(?:secret|token|api[_-]?key|password|credential)/iu.test(
        value.split('=', 1)[0] ?? '',
      ),
    ), 'credential-environment');
    require(container.HostConfig.NetworkMode === 'none', 'network');
    require(container.HostConfig.ReadonlyRootfs, 'read-only-root');
    require(container.HostConfig.CapDrop.includes('ALL'), 'capabilities');
    require((container.HostConfig.CapAdd ?? []).length ===
      0, 'added-capabilities');
    require(container.HostConfig.SecurityOpt.some((value) =>
      value.includes('no-new-privileges'),
    ), 'no-new-privileges');
    require(container.HostConfig.PidsLimit ===
      this.config.processLimit, 'process-limit');
    require(container.HostConfig.Memory === this.config.memoryBytes, 'memory');
    require(container.HostConfig.MemorySwap ===
      this.config.memoryBytes, 'memory-swap');
    require(container.HostConfig.NanoCpus ===
      Math.round(this.config.cpuCount * 1_000_000_000), 'cpu-limit');
    require(container.HostConfig.ShmSize === this.config.temporaryBytes, 'shm');
    require(tmpfs['/workspace'] ===
      `${LOCAL_CI_MOUNT_POLICY.workspace},size=${this.config.temporaryBytes}`, 'workspace-tmpfs');
    require(tmpfs['/tmp'] ===
      `${LOCAL_CI_MOUNT_POLICY.temporary},size=${this.config.temporaryBytes}`, 'tmp-tmpfs');
    require(Object.keys(tmpfs).length === 2, 'tmpfs-count');
    require(!container.HostConfig.Privileged, 'privileged');
    require(container.HostConfig.PidMode === '', 'pid-mode');
    require(container.HostConfig.IpcMode === 'private', 'ipc-mode');
    require((container.HostConfig.Devices ?? []).length === 0, 'devices');
    require((container.HostConfig.DeviceRequests ?? []).length ===
      0, 'device-requests');
    require(Object.keys(container.HostConfig.PortBindings ?? {}).length ===
      0, 'port-bindings');
    // Docker's Inspect Mounts list excludes tmpfs mounts; HostConfig.Tmpfs is
    // checked above, so the sole listed mount must be the read-only candidate.
    require(mounts.size === 1, 'bind-mount-count');
    require(mounts.get('/input')?.Type === 'bind', 'input-mount-type');
    require(mounts.get('/input')?.Source ===
      candidateRoot, 'input-mount-source');
    require(mounts.get('/input')?.RW === false, 'input-read-only');
    if (violations.length > 0) {
      throw new Error(
        `Docker container configuration violated local CI isolation (${violations.join(', ')})`,
      );
    }
  }

  private validateStagingContainer(
    container: ContainerConfig | undefined,
    image: string,
    runId: string,
  ): void {
    if (!container) throw new Error('Docker returned no staging container');
    if (
      container.Config.Image !== image ||
      container.Config.User !== '1000:1000' ||
      (container.Config.Env ?? []).some((value) =>
        /(?:secret|token|api[_-]?key|password|credential)/iu.test(
          value.split('=', 1)[0] ?? '',
        ),
      ) ||
      container.Config.Labels?.['aidlc.staging-run'] !== runId ||
      container.HostConfig.NetworkMode !== 'none' ||
      !container.HostConfig.ReadonlyRootfs ||
      !container.HostConfig.CapDrop.includes('ALL') ||
      (container.HostConfig.CapAdd ?? []).length !== 0 ||
      !container.HostConfig.SecurityOpt.some((item) =>
        item.includes('no-new-privileges'),
      ) ||
      container.HostConfig.PidsLimit !== this.config.processLimit ||
      container.HostConfig.Memory !== this.config.memoryBytes ||
      container.HostConfig.MemorySwap !== this.config.memoryBytes ||
      container.HostConfig.NanoCpus !==
        Math.round(this.config.cpuCount * 1_000_000_000) ||
      container.HostConfig.ShmSize !== this.config.temporaryBytes ||
      container.HostConfig.Tmpfs?.['/tmp'] !==
        `rw,noexec,nosuid,size=${this.config.temporaryBytes}` ||
      container.HostConfig.Privileged ||
      container.HostConfig.PidMode !== '' ||
      container.HostConfig.IpcMode !== 'private' ||
      (container.HostConfig.Devices ?? []).length !== 0 ||
      (container.HostConfig.DeviceRequests ?? []).length !== 0 ||
      Object.keys(container.HostConfig.PortBindings ?? {}).length !== 0 ||
      container.Mounts.some((mount) => mount.Type === 'bind')
    ) {
      throw new Error('Docker staging container violated the isolation policy');
    }
  }
}
