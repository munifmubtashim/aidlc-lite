import { createHash } from 'node:crypto';
import { EXPERIMENT_GROUPS, type ExperimentManifest } from './manifest.js';

export const SCHEDULE_ALGORITHM_VERSION = 'sha256-balanced-order-v1';

export interface ScheduledRun {
  readonly runId: string;
  readonly taskId: string;
  readonly difficulty: string;
  readonly starterRevision: string;
  readonly briefDigest: string;
  readonly repetition: number;
  readonly group: (typeof EXPERIMENT_GROUPS)[number];
  readonly groupOrder: number;
}

export type GroupCScheduledRun = ScheduledRun & { readonly group: 'C' };

export interface ExperimentSchedule {
  readonly version: 1;
  readonly studyId: string;
  readonly manifestDigest: string;
  readonly seed: string;
  readonly algorithmVersion: typeof SCHEDULE_ALGORITHM_VERSION;
  readonly runs: readonly ScheduledRun[];
  readonly digest: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new Error('Value cannot be serialized as JSON');
    }
    return serialized;
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const object = value as Record<string, unknown>;
  const entries = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  return `{${entries.join(',')}}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function experimentManifestDigest(manifest: ExperimentManifest): string {
  return sha256(canonicalJson(manifest));
}

function randomBelow(seed: string): (bound: number) => number {
  let counter = 0;
  const range = 0x1_0000_0000;
  return (bound) => {
    const ceiling = Math.floor(range / bound) * bound;
    for (;;) {
      const value = createHash('sha256')
        .update(seed, 'utf8')
        .update('\0')
        .update(String(counter++), 'ascii')
        .digest()
        .readUInt32BE(0);
      if (value < ceiling) return value % bound;
    }
  };
}

function permutations<T>(values: readonly T[]): T[][] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, index) =>
    permutations([...values.slice(0, index), ...values.slice(index + 1)]).map(
      (tail) => [value, ...tail],
    ),
  );
}

function shuffled<T>(
  values: readonly T[],
  random: (bound: number) => number,
): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = random(index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

function nextGroupOrder(
  counts: Map<string, number[]>,
  candidates: readonly (readonly string[])[],
): readonly string[] {
  let bestScore = Number.POSITIVE_INFINITY;
  let best: readonly string[] | undefined;
  for (const order of candidates) {
    let score = 0;
    for (const [position, group] of order.entries()) {
      const count = (counts.get(group) ?? [0, 0, 0])[position]! + 1;
      score += count * count;
    }
    if (score < bestScore) {
      bestScore = score;
      best = order;
    }
  }
  if (!best) throw new Error('No group order available');
  return best;
}

function freezeSchedule(schedule: ExperimentSchedule): ExperimentSchedule {
  for (const run of schedule.runs) Object.freeze(run);
  Object.freeze(schedule.runs);
  return Object.freeze(schedule);
}

/** Generate a deterministic schedule with balanced group positions. */
export function createExperimentSchedule(
  manifest: ExperimentManifest,
): ExperimentSchedule {
  const manifestDigest = experimentManifestDigest(manifest);
  const random = randomBelow(`${manifest.seed}\0${manifestDigest}`);
  const groupOrders = permutations(EXPERIMENT_GROUPS);
  const positionCounts = new Map<string, number[]>(
    EXPERIMENT_GROUPS.map((group) => [group, [0, 0, 0]]),
  );
  const runs: ScheduledRun[] = [];

  for (const task of manifest.tasks) {
    for (
      let repetition = 1;
      repetition <= manifest.repetitions;
      repetition += 1
    ) {
      const candidates = shuffled(groupOrders, random);
      const order = nextGroupOrder(positionCounts, candidates);
      for (const [groupOrder, group] of order.entries()) {
        positionCounts.get(group)![groupOrder]! += 1;
        const runId = sha256(
          [manifestDigest, task.taskId, String(repetition), group].join('\0'),
        );
        runs.push({
          runId,
          taskId: task.taskId,
          difficulty: task.difficulty,
          starterRevision: task.starterRevision,
          briefDigest: task.briefDigest,
          repetition,
          group: group as (typeof EXPERIMENT_GROUPS)[number],
          groupOrder,
        });
      }
    }
  }

  const body: Omit<ExperimentSchedule, 'digest'> = {
    version: 1 as const,
    studyId: manifest.studyId,
    manifestDigest,
    seed: manifest.seed,
    algorithmVersion: SCHEDULE_ALGORITHM_VERSION,
    runs,
  };
  return freezeSchedule({ ...body, digest: sha256(canonicalJson(body)) });
}

/** Reject tampered schedules or schedules generated from changed manifests. */
export function validateExperimentSchedule(
  manifest: ExperimentManifest,
  candidate: unknown,
): ExperimentSchedule {
  const expected = createExperimentSchedule(manifest);
  if (canonicalJson(candidate) !== canonicalJson(expected)) {
    throw new Error('Experiment schedule does not match manifest');
  }
  return expected;
}
