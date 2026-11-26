import { describe, expect, it } from 'vitest';
import { instructionsForGroup } from '../../src/experiment/instructions.js';
import { parseExperimentManifest } from '../../src/experiment/manifest.js';
import {
  assessUsage,
  elapsedLimitReached,
} from '../../src/experiment/limits.js';

const manifest = parseExperimentManifest({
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
    {
      taskId: 'task-1',
      difficulty: 'pilot',
      starterRevision: 'a'.repeat(40),
      briefDigest: 'b'.repeat(64),
    },
  ],
  limits: {
    wallClockMs: 1000,
    usage: { metric: 'tokens', maximum: 10, enforcement: 'between-calls' },
  },
});

describe('group instructions and run limits', () => {
  it('returns only the assigned group and rejects unknown groups', () => {
    const groupA = instructionsForGroup('A').content;
    const groupB = instructionsForGroup('B').content;
    const groupC = instructionsForGroup('C').content;
    expect(groupA).toContain('Development CI/CD is not assigned');
    expect(instructionsForGroup('A').workflow).toBe('prompt-driven');
    expect(instructionsForGroup('A').developmentCiAssigned).toBe(false);
    expect(groupA).not.toMatch(
      /AI-DLC|inception|approval gates|reviewer agents|task decomposition/u,
    );
    expect(groupA).not.toContain('failure reports');
    expect(groupB).toContain('shared CI integration contract');
    expect(groupB).toContain('run-scoped CI request file');
    expect(groupB).toContain('Never seek CI credentials');
    expect(instructionsForGroup('B').workflow).toBe('prompt-driven');
    expect(instructionsForGroup('B').developmentCiAssigned).toBe(true);
    expect(groupB).not.toMatch(
      /AI-DLC|inception|approval gates|reviewer agents|task decomposition/u,
    );
    expect(groupC).toContain('human approval before coding');
    expect(groupC).toContain("Group B's CI integration contract");
    expect(groupC).toContain('run-scoped CI request file');
    expect(groupC).toContain('Never seek CI credentials');
    expect(instructionsForGroup('C').workflow).toBe('aidlc-lite');
    expect(instructionsForGroup('C').developmentCiAssigned).toBe(true);
    expect(() => instructionsForGroup('D')).toThrow('Unknown experiment group');
  });

  it('reports observed usage, exhaustion, overshoot, and actual enforcement', () => {
    expect(
      assessUsage(manifest, {
        value: 12,
        source: 'fixture',
        observedAt: '2026-11-25T12:00:00Z',
        enforcement: 'between-calls',
      }),
    ).toEqual({
      limit: 10,
      observed: 12,
      remaining: 0,
      exhausted: true,
      overshoot: 2,
      hardEnforced: false,
      source: 'fixture',
      observedAt: '2026-11-25T12:00:00Z',
    });
    expect(() =>
      assessUsage(manifest, {
        value: Number.NaN,
        source: 'fixture',
        observedAt: '2026-11-25T12:00:00Z',
        enforcement: 'hard',
      }),
    ).toThrow('Invalid usage observation');
  });

  it('checks deadlines using monotonic elapsed time and rejects clock reversal', () => {
    expect(elapsedLimitReached(20, 1019, manifest)).toBe(false);
    expect(elapsedLimitReached(20, 1020, manifest)).toBe(true);
    expect(() => elapsedLimitReached(20, 19, manifest)).toThrow(
      'Invalid monotonic clock reading',
    );
  });
});
