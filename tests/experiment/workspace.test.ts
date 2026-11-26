import { describe, expect, it } from 'vitest';
import {
  disabledIsolationProvider,
  requireVerifiedIsolation,
  workerDispatchInstructions,
  workspaceRequestForRun,
} from '../../src/experiment/workspace.js';
import { instructionsForGroup } from '../../src/experiment/instructions.js';
import { createExperimentSchedule } from '../../src/experiment/schedule.js';
import { parseExperimentManifest } from '../../src/experiment/manifest.js';

describe('worker isolation fail-closed default', () => {
  it('does not provision or dispatch without an approved provider', async () => {
    expect(disabledIsolationProvider.dispatchEnabled).toBe(false);
    await expect(
      disabledIsolationProvider.provision({
        scheduledRunId: 'run-1',
        taskId: 'task-1',
        starterRevision: 'a'.repeat(40),
        briefDigest: 'b'.repeat(64),
      }),
    ).rejects.toThrow('Worker dispatch is disabled');
    expect(() => requireVerifiedIsolation(disabledIsolationProvider)).toThrow(
      'Worker dispatch is disabled',
    );
  });

  it('does not silently replace the unavailable provider with a path fallback', async () => {
    await expect(
      disabledIsolationProvider.provision({
        scheduledRunId: 'run-2',
        taskId: 'task-2',
        starterRevision: 'b'.repeat(40),
        briefDigest: 'c'.repeat(64),
      }),
    ).rejects.toThrow();
    expect(disabledIsolationProvider.id).toBe('unconfigured');
  });

  it('builds the same treatment-neutral workspace request for each group', () => {
    const schedule = createExperimentSchedule(
      parseExperimentManifest({
        version: 1,
        studyId: 'workspace-neutrality',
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
          usage: { metric: 'tokens', maximum: 100, enforcement: 'manual' },
        },
      }),
    );
    const requests = schedule.runs.map(workspaceRequestForRun);
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).toEqual({
        scheduledRunId: request.scheduledRunId,
        taskId: 'task-1',
        starterRevision: 'a'.repeat(40),
        briefDigest: 'b'.repeat(64),
      });
      expect(Object.hasOwn(request, 'group')).toBe(false);
    }
  });

  it('sends only the assigned prompt and CI treatment across the worker boundary', () => {
    for (const group of ['A', 'B', 'C'] as const) {
      const payload = workerDispatchInstructions(instructionsForGroup(group));
      expect(Object.keys(payload).sort()).toEqual([
        'content',
        'developmentCiAssigned',
      ]);
      expect(Object.hasOwn(payload, 'group')).toBe(false);
      expect(Object.hasOwn(payload, 'workflow')).toBe(false);
      if (group !== 'C') {
        expect(payload.content).not.toMatch(
          /AI-DLC|inception|approval gates|reviewer agents|task decomposition/u,
        );
      }
    }
  });
});
