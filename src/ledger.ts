import { constants as fsConstants } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse } from 'node:path';
import {
  Gate,
  GATES,
  Status,
  SUBMITTABLE_STATUSES,
  TERMINAL_STATUSES,
} from './state.js';
import {
  EventObjectSchema,
  parseEventAction,
  parseDigest,
  parseGate,
  parseRunId,
  parseUtcTimestamp,
  parseVersion,
  requireText,
  trimPythonWhitespace,
  type EventObject,
} from './schemas.js';
import { LedgerLock, syncDirectory, syncFile } from './locking.js';
import {
  NativeFsBoundary as native,
  researcherUid,
  type NativeHandle,
} from './native-fs.js';

export const LEDGER_VERSION = 2;

export interface Submission {
  readonly gate: Gate;
  readonly digest: string;
  readonly sequence: number;
  readonly archived: boolean | null;
}

export interface Run {
  readonly taskId: string;
  status: Status;
  readonly approvals: Map<Gate, Submission>;
  pending: Submission | null;
}

export type Runs = Map<string, Run>;
export type AppendEventInput =
  | { action: 'create'; runId: string; task_id: string }
  | { action: 'start' | 'finish'; runId: string }
  | { action: 'submit'; runId: string; phase: Gate; digest: string }
  | {
      action: 'decide';
      runId: string;
      phase: Gate;
      digest: string;
      decision: 'approve' | 'rework' | 'reject';
      submission_id: number;
      comments: string;
      approver: string;
    }
  | {
      action: 'invalidate';
      runId: string;
      phase: Gate;
      digest: string;
      comments: string;
    }
  | { action: 'fail' | 'exhaust'; runId: string; comments: string };
export type AppendEvent = (input: AppendEventInput) => Promise<void>;

type ArchiveStart = bigint | 'pre-archive' | null;

export function nextGate(run: Run): Gate | null {
  return GATES.find((gate) => !run.approvals.has(gate)) ?? null;
}

function requireEventGate(event: EventObject): Gate {
  return parseGate(event.phase);
}

function requireEventDigest(event: EventObject): string {
  return parseDigest(event.digest);
}

/** Apply one validated ledger entry to replayed in-memory state. */
export function applyEvent(
  runs: Runs,
  input: unknown,
  sequence: number,
  archiveStart: ArchiveStart,
): void {
  const parsed = EventObjectSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error('Invalid ledger event');
  }
  const event = parsed.data;
  const version = parseVersion(event.version);
  const runId = parseRunId(requireText(event, 'run_id'));
  const action = parseEventAction(event.action);
  const taskId = requireText(event, 'task_id');
  parseUtcTimestamp(requireText(event, 'timestamp'));

  if (action === 'create') {
    if (runs.has(runId) || taskId.length === 0) {
      throw new Error('Duplicate run or missing task');
    }
    runs.set(runId, {
      taskId,
      status: Status.Pending,
      approvals: new Map(),
      pending: null,
    });
    return;
  }

  const run = runs.get(runId);
  if (!run || taskId !== run.taskId || TERMINAL_STATUSES.has(run.status)) {
    throw new Error('Event does not apply to this run');
  }

  if (action === 'start' && run.status === Status.Pending) {
    run.status = Status.InProgress;
    return;
  }

  if (action === 'submit' && SUBMITTABLE_STATUSES.has(run.status)) {
    const gate = requireEventGate(event);
    const digest = requireEventDigest(event);
    if (gate !== nextGate(run)) {
      throw new Error('Gate is out of order or evidence digest is invalid');
    }
    const archived =
      version === LEDGER_VERSION
        ? true
        : archiveStart === null
          ? null
          : archiveStart === 'pre-archive'
            ? false
            : BigInt(sequence) >= archiveStart;
    run.pending = { gate, digest, sequence, archived };
    run.status = Status.AwaitingApproval;
    return;
  }

  if (
    action === 'decide' &&
    run.status === Status.AwaitingApproval &&
    run.pending
  ) {
    const submission = run.pending;
    const hasRecordedId = Object.hasOwn(event, 'submission_id');
    const recordedId =
      submission.archived || version === LEDGER_VERSION || hasRecordedId
        ? event.submission_id
        : submission.sequence;
    if (
      typeof recordedId !== 'number' ||
      !Number.isInteger(recordedId) ||
      recordedId !== submission.sequence ||
      parseGate(event.phase) !== submission.gate ||
      event.digest !== submission.digest
    ) {
      throw new Error('Decision does not match the pending submission');
    }
    requireText(event, 'approver');
    requireText(event, 'comments');
    const decision = requireText(event, 'decision');
    if (!['approve', 'rework', 'reject'].includes(decision)) {
      throw new Error('Invalid decision');
    }
    run.status = {
      approve: Status.Approved,
      rework: Status.ReworkRequired,
      reject: Status.Rejected,
    }[decision as 'approve' | 'rework' | 'reject'];
    if (decision === 'approve') {
      run.approvals.set(submission.gate, submission);
    }
    run.pending = null;
    return;
  }

  if (action === 'invalidate') {
    const gate = parseGate(event.phase);
    const submission =
      run.pending?.gate === gate
        ? run.pending
        : (run.approvals.get(gate) ?? null);
    if (!submission || event.digest !== submission.digest) {
      throw new Error('No approval or pending submission to invalidate');
    }
    requireText(event, 'comments');
    for (const affected of GATES.slice(GATES.indexOf(gate))) {
      run.approvals.delete(affected);
    }
    run.pending = null;
    run.status = Status.ReworkRequired;
    return;
  }

  if (
    action === 'finish' &&
    nextGate(run) === null &&
    run.status === Status.Approved
  ) {
    run.status = Status.Completed;
    return;
  }

  if (action === 'fail' || action === 'exhaust') {
    if (run.status === Status.Pending) {
      throw new Error(`Cannot ${action} while run is ${run.status}`);
    }
    const comments = event.comments;
    if (version === LEDGER_VERSION) {
      requireText(event, 'comments');
    } else if (typeof comments !== 'string') {
      throw new Error('Invalid legacy interruption reason');
    }
    run.pending = null;
    run.status = action === 'fail' ? Status.Failed : Status.BudgetExhausted;
    return;
  }

  throw new Error(`Cannot ${action} while run is ${run.status}`);
}

function skipWhitespace(value: string, start: number): number {
  let index = start;
  while (/\s/.test(value[index] ?? '')) {
    index += 1;
  }
  return index;
}

/** Yield universal-newline records without retaining the whole ledger in memory. */
async function* readLedgerLines(handle: NativeHandle): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pending = '';
  let skipLeadingLf = false;

  for (;;) {
    let text: string;
    try {
      // Decode after reading bytes so a UTF-8 code point split across native
      // read boundaries is retained by TextDecoder's streaming state.
      const chunk = native.readBytes(handle, 64 * 1024);
      if (chunk === null) break;
      text = decoder.decode(chunk, { stream: true });
    } catch (error) {
      throw new Error('Ledger cannot be replayed: invalid UTF-8', {
        cause: error,
      });
    }
    if (text.length === 0) continue;
    if (skipLeadingLf) {
      if (text.startsWith('\n')) text = text.slice(1);
      skipLeadingLf = false;
    }
    pending += text;
    let start = 0;
    for (let index = 0; index < pending.length; index += 1) {
      const ending = pending[index];
      if (ending !== '\r' && ending !== '\n') continue;
      yield pending.slice(start, index);
      if (ending === '\r') {
        if (pending[index + 1] === '\n') index += 1;
        else if (index === pending.length - 1) skipLeadingLf = true;
      }
      start = index + 1;
    }
    pending = pending.slice(start);
  }

  try {
    pending += decoder.decode();
  } catch (error) {
    throw new Error('Ledger cannot be replayed: invalid UTF-8', {
      cause: error,
    });
  }
  if (pending.length > 0) {
    throw new Error('Ledger cannot be replayed: incomplete event');
  }
}

/** Preserve Python's distinction between JSON integer tokens and floats like 2.0. */
function validateIntegerTokens(line: string, action: unknown): void {
  const integerTokens = new Map<string, string>();
  let index = skipWhitespace(line, 0);
  if (line[index] !== '{') {
    return;
  }
  index += 1;
  while (index < line.length) {
    index = skipWhitespace(line, index);
    if (line[index] === '}') {
      break;
    }
    const keyStart = index;
    let escaped = false;
    index += 1;
    while (index < line.length) {
      const character = line[index++];
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        break;
      }
    }
    const key = JSON.parse(line.slice(keyStart, index)) as string;
    index = skipWhitespace(line, index);
    if (line[index++] !== ':') {
      return;
    }
    index = skipWhitespace(line, index);
    const valueStart = index;
    let depth = 0;
    let inString = false;
    escaped = false;
    while (index < line.length) {
      const character = line[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (character === '\\') {
          escaped = true;
        } else if (character === '"') {
          inString = false;
        }
      } else if (character === '"') {
        inString = true;
      } else if (character === '{' || character === '[') {
        depth += 1;
      } else if (character === '}' || character === ']') {
        if (depth === 0) {
          break;
        }
        depth -= 1;
      } else if (character === ',' && depth === 0) {
        break;
      }
      index += 1;
    }
    const rawValue = line.slice(valueStart, index).trim();
    if (key === 'version' || (key === 'submission_id' && action === 'decide')) {
      integerTokens.set(key, rawValue);
    }
    if (line[index] !== ',') {
      break;
    }
    index += 1;
  }
  for (const [key, rawValue] of integerTokens) {
    if (/^[-0-9]/.test(rawValue) && !/^-?(?:0|[1-9][0-9]*)$/.test(rawValue)) {
      throw new Error(`Invalid integer encoding for ${key}`);
    }
  }
}

/**
 * Windows applies ".." to the path text before touching the filesystem, so
 * "link/../x" ignores where the link points and "file/../x" ignores that
 * "file" is not a directory. Resolve the parent components the way POSIX
 * does, keeping the final component untouched so the opener can still reject
 * a final link.
 */
async function resolveParentLikePosix(input: string): Promise<string> {
  const absolute = isAbsolute(input) ? input : `${process.cwd()}\\${input}`;
  const { root } = parse(absolute);
  const parts = absolute
    .slice(root.length)
    .split(/[\\/]/u)
    .filter((part) => part !== '' && part !== '.');
  const last = parts.pop();
  if (last === undefined) return root;
  let current = root;
  for (const part of parts) {
    if (part === '..') {
      const info = await lstat(current);
      if (info.isSymbolicLink()) current = await realpath(current);
      else if (!info.isDirectory()) {
        throw new Error('Ledger parent must be a directory');
      }
      current = dirname(current);
      continue;
    }
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink()) {
      current = await realpath(current);
    }
  }
  return join(current, last);
}

export class Ledger {
  private closed = false;
  private activeTransactions = 0;

  private constructor(
    readonly root: string,
    private readonly rootHandle: NativeHandle,
  ) {}

  /** Borrowed root descriptor; callers must not close it. */
  get nativeRoot(): NativeHandle {
    this.ensureOpen();
    return this.rootHandle;
  }

  /** Close this Ledger's owned root descriptor after its transactions finish. */
  close(): void {
    if (this.closed) return;
    if (this.activeTransactions > 0) {
      throw new Error('Cannot close ledger while a transaction is active');
    }
    native.close(this.rootHandle);
    this.closed = true;
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('Ledger is closed');
  }

  static async open(path: string): Promise<Ledger> {
    if (path.length === 0) {
      throw new Error('Ledger must be a private directory');
    }
    const segments = path.split('/');
    while (segments.at(-1) === '' || segments.at(-1) === '.') {
      segments.pop();
    }
    let requested = segments.join('/') || (path.startsWith('/') ? '/' : '.');
    if (process.platform === 'win32') {
      requested = await resolveParentLikePosix(requested);
    }
    // Validate the unresolved parent before realpath can normalize an invalid
    // file/.. traversal into a different, otherwise valid ledger directory.
    const parentInfo = await stat(dirname(requested));
    if (!parentInfo.isDirectory()) {
      throw new Error('Ledger parent must be a directory');
    }
    // Resolve the parent in filesystem order before joining anything beneath it.
    // Keep the final component available so the native opener can reject links.
    const root = join(await realpath(dirname(requested)), basename(requested));
    let rootHandle: NativeHandle;
    try {
      // Python's Path.mkdir(exist_ok=True) accepts an existing terminal `..`.
      // The parent validation above ensures its preceding component exists;
      // opening without create preserves that behavior without asking native
      // creation APIs to create a parent component.
      rootHandle = native.openRoot(root, basename(requested) !== '..');
    } catch (error) {
      if (
        error instanceof Error &&
        /validate root|openat ledger root|openat directory component/.test(
          error.message,
        )
      ) {
        throw new Error('Ledger must be a private directory', { cause: error });
      }
      throw error;
    }
    return new Ledger(root, rootHandle);
  }

  async transaction<T>(
    action: (runs: Runs, append: AppendEvent) => Promise<T>,
    options: { requireDurable?: boolean } = {},
  ): Promise<T> {
    this.ensureOpen();
    this.activeTransactions += 1;
    let lock: LedgerLock | undefined;
    try {
      lock = await LedgerLock.acquire(this.rootHandle);
      const handle = lock.fileHandle;
      const info = native.stat(handle);
      const uid = researcherUid();
      if (
        !info.file ||
        uid === undefined ||
        info.uid !== uid ||
        info.mode & 0o077
      ) {
        throw new Error('Ledger file must be private and researcher-owned');
      }

      const runs = new Map<string, Run>();
      let sequence = 0;
      let legacyEnd = 0;
      let currentFormat = false;
      const archiveStart = await this.legacyArchiveStart();
      try {
        let index = 0;
        for await (const line of readLedgerLines(handle)) {
          if (line.length === 0) throw new Error('Invalid blank ledger record');
          sequence = ++index;
          const event: unknown = JSON.parse(line);
          const { action: eventAction, version } =
            EventObjectSchema.parse(event);
          validateIntegerTokens(line, eventAction);
          if (currentFormat && version !== LEDGER_VERSION) {
            throw new Error('Ledger format regressed');
          }
          applyEvent(runs, event, sequence, archiveStart);
          currentFormat = version === LEDGER_VERSION;
          if (!currentFormat) {
            legacyEnd = sequence;
          }
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'Ledger cannot be replayed: invalid UTF-8'
        ) {
          throw error;
        }
        throw new Error('Ledger cannot be replayed', { cause: error });
      }
      if (
        archiveStart !== null &&
        archiveStart !== 'pre-archive' &&
        archiveStart > BigInt(legacyEnd)
      ) {
        throw new Error(
          'Legacy archive cutoff is outside the unversioned event history',
        );
      }
      if (options.requireDurable) {
        await syncFile(handle);
      }

      const append: AppendEvent = async (input) => {
        const { action: nextAction, runId, ...fields } = input;
        const run = runs.get(runId);
        const taskId =
          run?.taskId ?? ('task_id' in input ? input.task_id : undefined);
        if (typeof taskId !== 'string') {
          throw new Error('Invalid event field: task_id');
        }
        const event: EventObject = {
          version: LEDGER_VERSION,
          action: nextAction,
          run_id: runId,
          task_id: taskId,
          timestamp: new Date().toISOString().replace('Z', '+00:00'),
          ...fields,
        };
        applyEvent(runs, event, sequence + 1, null);
        await syncDirectory(this.rootHandle, this.root);
        try {
          native.write(handle, `${JSON.stringify(event)}\n`);
          await syncFile(handle);
        } catch (error) {
          throw new Error(
            `Outcome uncertain for ${nextAction} on run ${runId}. Check the ledger before retrying.`,
            { cause: error },
          );
        }
        sequence += 1;
      };

      return await action(runs, append);
    } finally {
      try {
        if (lock) await lock.release();
      } finally {
        this.activeTransactions -= 1;
      }
    }
  }

  private async legacyArchiveStart(): Promise<ArchiveStart> {
    let handle: NativeHandle;
    try {
      handle = native.openChild(
        this.rootHandle,
        'legacy-archive-start',
        fsConstants.O_RDONLY,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('No such file or directory')
      )
        return null;
      throw error;
    }
    try {
      const info = native.stat(handle);
      if (!info.file || info.uid !== researcherUid()) {
        throw new Error(
          'Legacy archive metadata must be a regular researcher-owned file',
        );
      }
      const chunks: Buffer[] = [];
      for (;;) {
        const chunk = native.readBytes(handle, 64 * 1024);
        if (chunk === null) break;
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      let value: string;
      try {
        value = trimPythonWhitespace(
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            bytes,
          ),
        );
      } catch (error) {
        throw new Error('Ledger cannot be replayed', { cause: error });
      }
      if (/^[1-9][0-9]*$/.test(value)) {
        return BigInt(value);
      }
      if (value === 'pre-archive') {
        return value;
      }
      throw new Error('Ledger cannot be replayed');
    } catch (error) {
      throw error;
    } finally {
      native.close(handle);
    }
  }
}
