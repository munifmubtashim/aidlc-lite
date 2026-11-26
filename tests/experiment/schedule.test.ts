import { describe, expect, it } from 'vitest';
import {
  parseExperimentManifest,
  type ExperimentManifest,
} from '../../src/experiment/manifest.js';
import {
  createExperimentSchedule,
  validateExperimentSchedule,
} from '../../src/experiment/schedule.js';

const starterRevision = 'a'.repeat(40);
const briefDigest = 'b'.repeat(64);

function fixture(): ExperimentManifest {
  return parseExperimentManifest({
    version: 1,
    studyId: 'study-2026-pilot',
    seed: 'researcher-provided-seed',
    repetitions: 2,
    groups: ['A', 'B', 'C'],
    developmentCi: {
      provider: 'local-docker',
      pipelineVersion: 'm3-ci-v1',
      configurationDigest: 'a'.repeat(64),
    },
    tasks: [
      {
        taskId: 'crud-01',
        difficulty: 'pilot',
        starterRevision,
        briefDigest,
      },
      {
        taskId: 'validation-01',
        difficulty: 'pilot',
        starterRevision,
        briefDigest,
      },
    ],
    limits: {
      wallClockMs: 3_600_000,
      usage: {
        metric: 'provider-reported-tokens',
        maximum: 100_000,
        enforcement: 'between-calls',
      },
    },
  });
}

describe('experiment manifest and seeded schedule', () => {
  it('rejects malformed versions, incomplete groups, duplicate tasks, and limits', () => {
    const base = fixture();
    expect(() => parseExperimentManifest({ ...base, version: 2 })).toThrow(
      'Invalid experiment manifest',
    );
    expect(() =>
      parseExperimentManifest({ ...base, groups: ['A', 'B'] }),
    ).toThrow('Invalid experiment manifest');
    expect(() =>
      parseExperimentManifest({
        ...base,
        tasks: [base.tasks[0], base.tasks[0]],
      }),
    ).toThrow('Invalid experiment manifest');
    expect(() =>
      parseExperimentManifest({
        ...base,
        limits: { ...base.limits, wallClockMs: 0 },
      }),
    ).toThrow('Invalid experiment manifest');
    expect(() => parseExperimentManifest({ ...base, extra: true })).toThrow(
      'Invalid experiment manifest',
    );
  });

  it('requires an explicit supported CI provider and pipeline version', () => {
    const base = fixture();
    expect(() =>
      parseExperimentManifest({ ...base, developmentCi: undefined }),
    ).toThrow('Invalid experiment manifest');
    expect(() =>
      parseExperimentManifest({
        ...base,
        developmentCi: { provider: 'github-actions' },
      }),
    ).toThrow('Invalid experiment manifest');
    expect(
      parseExperimentManifest({
        ...base,
        developmentCi: {
          provider: 'local-docker',
          pipelineVersion: 'm3-ci-v1',
          configurationDigest: 'a'.repeat(64),
        },
      }).developmentCi.provider,
    ).toBe('local-docker');
  });

  it('detaches and freezes caller input', () => {
    const input = {
      version: 1,
      studyId: 'study',
      seed: 'seed',
      repetitions: 1,
      groups: ['A', 'B', 'C'],
      developmentCi: {
        provider: 'local-docker',
        pipelineVersion: 'm3-ci-v1',
        configurationDigest: 'a'.repeat(64),
      },
      tasks: [
        { taskId: 'task-1', difficulty: 'pilot', starterRevision, briefDigest },
      ],
      limits: {
        wallClockMs: 60_000,
        usage: { metric: 'tokens', maximum: 5, enforcement: 'manual' },
      },
    } as const;
    const parsed = parseExperimentManifest(input);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.tasks)).toBe(true);
    expect(Object.isFrozen(parsed.tasks[0])).toBe(true);
  });

  it('creates a deterministic, balanced schedule with complete matched blocks', () => {
    const manifest = fixture();
    const first = createExperimentSchedule(manifest);
    const second = createExperimentSchedule(manifest);
    expect(first).toEqual(second);
    expect(first.runs).toHaveLength(12);
    expect(new Set(first.runs.map((run) => run.runId)).size).toBe(12);

    const blocks = new Map<string, typeof first.runs>();
    for (const run of first.runs) {
      const key = `${run.taskId}:${run.repetition}`;
      blocks.set(key, [...(blocks.get(key) ?? []), run]);
    }
    for (const block of blocks.values()) {
      expect(block.map((run) => run.group).sort()).toEqual(['A', 'B', 'C']);
      expect(block.map((run) => run.groupOrder).sort()).toEqual([0, 1, 2]);
    }

    const counts = new Map<string, number[]>([
      ['A', [0, 0, 0]],
      ['B', [0, 0, 0]],
      ['C', [0, 0, 0]],
    ]);
    for (const run of first.runs) {
      counts.get(run.group)![run.groupOrder]! += 1;
    }
    for (const positionCounts of counts.values()) {
      expect(
        Math.max(...positionCounts) - Math.min(...positionCounts),
      ).toBeLessThanOrEqual(1);
    }
  });

  it('changes with the seed and detects schedule tampering or manifest drift', () => {
    const manifest = fixture();
    const schedule = createExperimentSchedule(manifest);
    const changedSeed = parseExperimentManifest({
      ...manifest,
      seed: 'other-seed',
    });
    expect(createExperimentSchedule(changedSeed).digest).not.toBe(
      schedule.digest,
    );
    expect(validateExperimentSchedule(manifest, schedule)).toEqual(schedule);

    const tampered = {
      ...schedule,
      runs: schedule.runs.map((run, index) =>
        index === 0 ? { ...run, group: 'C' } : run,
      ),
    };
    expect(() => validateExperimentSchedule(manifest, tampered)).toThrow(
      'Experiment schedule does not match manifest',
    );

    const changedTask = parseExperimentManifest({
      ...manifest,
      tasks: manifest.tasks.map((task, index) =>
        index === 0 ? { ...task, briefDigest: 'c'.repeat(64) } : task,
      ),
    });
    expect(() => validateExperimentSchedule(changedTask, schedule)).toThrow(
      'Experiment schedule does not match manifest',
    );
    const changedCiProvider = parseExperimentManifest({
      ...manifest,
      developmentCi: {
        provider: 'github-actions',
        pipelineVersion: 'm3-ci-v1',
        configurationDigest: 'c'.repeat(64),
      },
    });
    expect(() =>
      validateExperimentSchedule(changedCiProvider, schedule),
    ).toThrow('Experiment schedule does not match manifest');
  });
});
