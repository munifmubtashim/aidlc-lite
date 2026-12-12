import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  NativeFsBoundary as native,
  researcherUid,
  type NativeHandle,
} from '../native-fs.js';
import {
  parseExperimentManifest,
  type ExperimentManifest,
} from './manifest.js';
import {
  validateExperimentSchedule,
  type ExperimentSchedule,
} from './schedule.js';
import { z } from 'zod';
import {
  CandidateSnapshotSchema,
  type CandidateSnapshot,
} from './ci-contract.js';
import { digestCandidateFiles } from './candidate.js';

const DIRECTORY_NAME = 'experiment-control';
const DIRECTORY_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY;
const EVENT_FILE = 'runs.jsonl';
const EVENT_SCHEMA = z.object({
  version: z.literal(1),
  sequence: z.number().int().positive(),
  eventId: z.string().uuid(),
  runId: z.string().regex(/^[a-f0-9]{64}$/u),
  type: z.enum([
    'run-started',
    'run-stopped',
    'run-submitted',
    'run-failed',
    'run-timed-out',
    'usage-exhausted',
    'run-rejected',
    'run-unrecoverable-failure',
    'ci-requested',
    'ci-queued',
    'ci-running',
    'ci-passed',
    'ci-failed',
    'ci-cancelled',
    'ci-timed-out',
    'ci-unavailable',
    'staging-passed',
    'staging-failed',
    'staging-not-applicable',
    'staging-not-run',
    'artifact-frozen',
  ]),
  timestamp: z.string().datetime({ offset: true }),
  details: z.record(z.string(), z.unknown()),
});

export type RunLifecycleType = z.infer<typeof EVENT_SCHEMA>['type'];
export type RunLifecycleEvent = z.infer<typeof EVENT_SCHEMA>;

export interface RunLifecycleInput {
  readonly runId: string;
  readonly type: RunLifecycleType;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface FrozenCandidateResult {
  readonly name: string;
  readonly digest: string;
  readonly bytes: number;
}

function requirePrivate(handle: NativeHandle, label: string): void {
  const info = native.stat(handle);
  const uid = researcherUid();
  if (
    !info.directory ||
    uid === undefined ||
    info.uid !== uid ||
    info.mode & 0o077
  ) {
    throw new Error(`${label} must be a private researcher-owned directory`);
  }
}

function openControlDirectory(root: NativeHandle): NativeHandle {
  const existing = native.statChild(root, DIRECTORY_NAME);
  if (existing && !existing.directory) {
    throw new Error('Experiment control path must be a directory');
  }
  if (!existing) {
    try {
      native.mkdirChild(root, DIRECTORY_NAME);
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('File exists'))) {
        throw error;
      }
    }
  }
  const directory = native.openChild(root, DIRECTORY_NAME, DIRECTORY_FLAGS);
  try {
    requirePrivate(directory, 'Experiment control directory');
    if (!existing) {
      native.sync(directory);
      native.sync(root);
    }
    return directory;
  } catch (error) {
    native.close(directory);
    throw error;
  }
}

function readAll(handle: NativeHandle): Buffer {
  const chunks: Buffer[] = [];
  for (;;) {
    const chunk = native.readBytes(handle, 64 * 1024);
    if (chunk === null) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJournal(bytes: Buffer): RunLifecycleEvent[] {
  if (bytes.length === 0) return [];
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error('Experiment journal is not valid UTF-8', { cause: error });
  }
  if (!text.endsWith('\n')) throw new Error('Experiment journal is incomplete');
  const events: RunLifecycleEvent[] = [];
  for (const [index, line] of text.slice(0, -1).split('\n').entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`Invalid experiment journal event ${index + 1}`, {
        cause: error,
      });
    }
    const result = EVENT_SCHEMA.safeParse(parsed);
    if (!result.success || result.data.sequence !== index + 1) {
      throw new Error(`Invalid experiment journal event ${index + 1}`);
    }
    events.push(result.data);
  }
  return events;
}

function readOptionalFile(
  directory: NativeHandle,
  name: string,
): Buffer | null {
  const entry = native.statChild(directory, name);
  if (!entry) return null;
  if (!entry.file)
    throw new Error(`Experiment artifact must be a regular file: ${name}`);
  const handle = native.openChild(directory, name, fsConstants.O_RDONLY);
  try {
    const info = native.stat(handle);
    const uid = researcherUid();
    if (
      !info.file ||
      uid === undefined ||
      info.uid !== uid ||
      info.mode & 0o077
    ) {
      throw new Error(
        `Experiment artifact must be private and researcher-owned: ${name}`,
      );
    }
    return readAll(handle);
  } finally {
    native.close(handle);
  }
}

function writeImmutable(
  directory: NativeHandle,
  name: string,
  bytes: Buffer,
): void {
  const current = readOptionalFile(directory, name);
  if (current) {
    if (current.equals(bytes)) return;
    throw new Error(
      `Experiment artifact already exists with different content: ${name}`,
    );
  }

  const temporary = `.tmp-${randomUUID().replaceAll('-', '')}`;
  const handle = native.openChild(
    directory,
    temporary,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
  );
  try {
    native.writeBytes(handle, bytes);
    native.sync(handle);
  } finally {
    native.close(handle);
  }

  try {
    native.renameNoReplace(directory, temporary, directory, name);
    native.sync(directory);
  } catch (error) {
    // Retain a failed temporary for researcher recovery; do not unlink a name
    // whose entry identity may have changed after its descriptor was closed.
    throw new Error(`Could not publish experiment artifact ${name}`, {
      cause: error,
    });
  }
}

function serialize(value: unknown): Buffer {
  const text = JSON.stringify(value);
  if (text === undefined)
    throw new Error('Experiment data is not serializable');
  return Buffer.from(`${text}\n`, 'utf8');
}

function waitForLock(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

async function lock(handle: NativeHandle): Promise<void> {
  while (!native.tryLock(handle, true)) await waitForLock();
}

/** Separate, descriptor-anchored control store; the root handle is borrowed. */
export class ExperimentStore {
  private closed = false;

  private constructor(private readonly directory: NativeHandle) {}

  static open(ledgerRoot: NativeHandle): ExperimentStore {
    return new ExperimentStore(openControlDirectory(ledgerRoot));
  }

  close(): void {
    if (this.closed) return;
    native.close(this.directory);
    this.closed = true;
  }

  initialize(
    manifest: ExperimentManifest,
    candidateSchedule: unknown,
  ): ExperimentSchedule {
    this.ensureOpen();
    const validatedManifest = parseExperimentManifest(manifest);
    const schedule = validateExperimentSchedule(
      validatedManifest,
      candidateSchedule,
    );
    const manifestBytes = serialize(validatedManifest);
    const scheduleBytes = serialize(schedule);
    writeImmutable(this.directory, 'manifest.json', manifestBytes);
    writeImmutable(this.directory, 'schedule.json', scheduleBytes);
    return schedule;
  }

  freezeCandidate(
    runId: string,
    snapshotInput: unknown,
    provenance: Readonly<Record<string, unknown>>,
  ): FrozenCandidateResult {
    this.ensureOpen();
    if (!/^[a-f0-9]{64}$/u.test(runId)) {
      throw new Error('Invalid candidate run ID');
    }
    const snapshot = CandidateSnapshotSchema.parse(snapshotInput);
    if (digestCandidateFiles(snapshot.files) !== snapshot.digest) {
      throw new Error('Candidate digest does not match its content manifest');
    }
    const directory = openChildDirectory(this.directory, 'artifacts');
    try {
      const name = `${runId}-${snapshot.digest}.json`;
      const bytes = serialize({
        version: 1,
        runId,
        candidateDigest: snapshot.digest,
        provenance,
        snapshot,
      });
      writeImmutable(directory, name, bytes);
      return Object.freeze({
        name,
        digest: snapshot.digest,
        bytes: bytes.length,
      });
    } finally {
      native.close(directory);
    }
  }

  saveCandidateCheckpoint(
    runId: string,
    sequence: number,
    snapshotInput: unknown,
  ): string {
    this.ensureOpen();
    if (
      !/^[a-f0-9]{64}$/u.test(runId) ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1
    ) {
      throw new Error('Invalid CI candidate checkpoint identity');
    }
    const snapshot = CandidateSnapshotSchema.parse(snapshotInput);
    if (digestCandidateFiles(snapshot.files) !== snapshot.digest) {
      throw new Error(
        'CI candidate checkpoint digest does not match its content',
      );
    }
    const directory = openChildDirectory(this.directory, 'ci-checkpoints');
    try {
      const name = `${runId}-${sequence}-${snapshot.digest}.json`;
      writeImmutable(
        directory,
        name,
        serialize({ version: 1, runId, sequence, snapshot }),
      );
      return name;
    } finally {
      native.close(directory);
    }
  }

  readCandidateCheckpoint(
    runId: string,
    sequence: number,
    digest: string,
  ): CandidateSnapshot | null {
    this.ensureOpen();
    if (
      !/^[a-f0-9]{64}$/u.test(runId) ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      !/^[a-f0-9]{64}$/u.test(digest)
    ) {
      throw new Error('Invalid CI candidate checkpoint identity');
    }
    const directory = openChildDirectory(this.directory, 'ci-checkpoints');
    try {
      const bytes = readOptionalFile(
        directory,
        `${runId}-${sequence}-${digest}.json`,
      );
      if (!bytes) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch (error) {
        throw new Error('CI candidate checkpoint is invalid JSON', {
          cause: error,
        });
      }
      const envelope = z
        .object({
          version: z.literal(1),
          runId: z.string().regex(/^[a-f0-9]{64}$/u),
          sequence: z.number().int().positive(),
          snapshot: CandidateSnapshotSchema,
        })
        .strict()
        .parse(parsed);
      if (
        envelope.runId !== runId ||
        envelope.sequence !== sequence ||
        envelope.snapshot.digest !== digest ||
        digestCandidateFiles(envelope.snapshot.files) !== digest
      ) {
        throw new Error('CI candidate checkpoint identity mismatch');
      }
      return envelope.snapshot;
    } finally {
      native.close(directory);
    }
  }

  deleteCandidateCheckpoint(
    runId: string,
    sequence: number,
    digest: string,
  ): void {
    this.ensureOpen();
    if (
      !/^[a-f0-9]{64}$/u.test(runId) ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      !/^[a-f0-9]{64}$/u.test(digest)
    ) {
      throw new Error('Invalid CI candidate checkpoint identity');
    }
    const directory = openChildDirectory(this.directory, 'ci-checkpoints');
    try {
      const name = `${runId}-${sequence}-${digest}.json`;
      const entry = native.statChild(directory, name);
      if (!entry) return;
      if (!entry.file)
        throw new Error('CI candidate checkpoint is not a regular file');
      native.unlinkChild(directory, name, false);
      native.sync(directory);
    } finally {
      native.close(directory);
    }
  }

  async append(input: RunLifecycleInput): Promise<RunLifecycleEvent> {
    this.ensureOpen();
    if (!/^[a-f0-9]{64}$/u.test(input.runId)) {
      throw new Error('Invalid scheduled run ID');
    }
    const flags =
      fsConstants.O_RDWR |
      fsConstants.O_CREAT |
      fsConstants.O_APPEND |
      fsConstants.O_NOFOLLOW;
    const existed = native.statChild(this.directory, EVENT_FILE) !== null;
    const handle = native.openChild(this.directory, EVENT_FILE, flags);
    try {
      requirePrivateFile(handle);
      await lock(handle);
      const events = parseJournal(readAll(handle));
      const event = EVENT_SCHEMA.parse({
        version: 1,
        sequence: events.length + 1,
        eventId: randomUUID(),
        runId: input.runId,
        type: input.type,
        timestamp: new Date().toISOString(),
        details: input.details ?? {},
      });
      native.writeBytes(handle, serialize(event));
      native.sync(handle);
      if (!existed) native.sync(this.directory);
      return event;
    } finally {
      try {
        native.unlock(handle);
      } catch {
        // Unlock can report an error when acquisition itself failed.
      }
      native.close(handle);
    }
  }

  async replay(): Promise<readonly RunLifecycleEvent[]> {
    this.ensureOpen();
    const existed = native.statChild(this.directory, EVENT_FILE) !== null;
    const handle = native.openChild(
      this.directory,
      EVENT_FILE,
      fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_APPEND,
    );
    try {
      requirePrivateFile(handle);
      if (!existed) {
        native.sync(handle);
        native.sync(this.directory);
      }
      await lock(handle);
      return Object.freeze(parseJournal(readAll(handle)));
    } finally {
      try {
        native.unlock(handle);
      } catch {
        // Unlock can report an error when acquisition itself failed.
      }
      native.close(handle);
    }
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('Experiment store is closed');
    requirePrivate(this.directory, 'Experiment control directory');
  }
}

function requirePrivateFile(handle: NativeHandle): void {
  const info = native.stat(handle);
  const uid = researcherUid();
  if (
    !info.file ||
    uid === undefined ||
    info.uid !== uid ||
    info.mode & 0o077
  ) {
    throw new Error(
      'Experiment journal must be a private researcher-owned file',
    );
  }
}

function openChildDirectory(parent: NativeHandle, name: string): NativeHandle {
  const existing = native.statChild(parent, name);
  if (existing && !existing.directory) {
    throw new Error(`Experiment artifact path is not a directory: ${name}`);
  }
  if (!existing) {
    try {
      native.mkdirChild(parent, name);
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('File exists'))) {
        throw error;
      }
    }
  }
  const directory = native.openChild(parent, name, DIRECTORY_FLAGS);
  try {
    requirePrivate(directory, 'Experiment artifact directory');
    if (!existing) {
      native.sync(directory);
      native.sync(parent);
    }
    return directory;
  } catch (error) {
    native.close(directory);
    throw error;
  }
}
