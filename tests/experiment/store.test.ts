import { afterEach, describe, expect, it } from 'vitest';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../../src/ledger.js';
import { FS_BACKEND } from '../../src/native-fs.js';
import { parseExperimentManifest } from '../../src/experiment/manifest.js';
import { createExperimentSchedule } from '../../src/experiment/schedule.js';
import { ExperimentStore } from '../../src/experiment/store.js';
import { createHash } from 'node:crypto';
import { digestCandidateFiles } from '../../src/experiment/candidate.js';

const roots: string[] = [];
const runId = 'c'.repeat(64);

async function setup() {
  const parent = await mkdtemp(join(tmpdir(), 'aidlc-experiment-store-'));
  roots.push(parent);
  const root = join(parent, 'ledger');
  await mkdir(root, { mode: 0o700 });
  const ledger = await Ledger.open(root);
  return { parent, root, ledger };
}

function manifest() {
  return parseExperimentManifest({
    version: 1,
    studyId: 'store-test',
    seed: 'store-seed',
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
      wallClockMs: 60_000,
      usage: { metric: 'tokens', maximum: 100, enforcement: 'manual' },
    },
  });
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('descriptor-relative experiment store', () => {
  it('publishes immutable manifest and schedule and replays lifecycle events', async () => {
    const { ledger } = await setup();
    const store = ExperimentStore.open(ledger.nativeRoot);
    try {
      const study = manifest();
      const schedule = createExperimentSchedule(study);
      expect(store.initialize(study, schedule)).toEqual(schedule);
      expect(store.initialize(study, schedule)).toEqual(schedule);
      const started = await store.append({ runId, type: 'run-started' });
      const failed = await store.append({
        runId,
        type: 'run-failed',
        details: { reason: 'fixture failure' },
      });
      expect(started.sequence).toBe(1);
      expect(failed.sequence).toBe(2);
      expect(await store.replay()).toEqual([started, failed]);
    } finally {
      store.close();
      ledger.close();
    }
  });

  it('rejects different content for an already published manifest', async () => {
    const { ledger } = await setup();
    const store = ExperimentStore.open(ledger.nativeRoot);
    try {
      const study = manifest();
      const schedule = createExperimentSchedule(study);
      store.initialize(study, schedule);
      const changed = parseExperimentManifest({
        ...study,
        seed: 'changed-seed',
      });
      expect(() =>
        store.initialize(changed, createExperimentSchedule(changed)),
      ).toThrow('already exists with different content');
    } finally {
      store.close();
      ledger.close();
    }
  });

  it('persists a digest-checked private candidate checkpoint for CI recovery', async () => {
    const { ledger } = await setup();
    const store = ExperimentStore.open(ledger.nativeRoot);
    const bytes = Buffer.from([0, 255, 9]);
    const file = {
      path: 'src/payload.bin',
      mode: '100644' as const,
      contentBase64: bytes.toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const snapshot = {
      version: 1 as const,
      digest: digestCandidateFiles([file]),
      totalBytes: bytes.length,
      files: [file],
    };
    try {
      const name = store.saveCandidateCheckpoint(runId, 1, snapshot);
      expect(name).toContain(snapshot.digest);
      expect(store.readCandidateCheckpoint(runId, 1, snapshot.digest)).toEqual(
        snapshot,
      );
      expect(() =>
        store.readCandidateCheckpoint(runId, 1, '0'.repeat(64)),
      ).not.toThrow();
      expect(() =>
        store.saveCandidateCheckpoint(runId, 2, {
          ...snapshot,
          digest: '0'.repeat(64),
        }),
      ).toThrow('digest does not match');
      store.deleteCandidateCheckpoint(runId, 1, snapshot.digest);
      expect(
        store.readCandidateCheckpoint(runId, 1, snapshot.digest),
      ).toBeNull();
    } finally {
      store.close();
      ledger.close();
    }
  });

  it('keeps writes anchored to the opened ledger identity after root replacement', async () => {
    const { root, ledger } = await setup();
    const store = ExperimentStore.open(ledger.nativeRoot);
    const moved = `${root}-moved`;
    try {
      const study = manifest();
      store.initialize(study, createExperimentSchedule(study));
      await rename(root, moved);
      await mkdir(root, { mode: 0o700 });
      if (FS_BACKEND === 'portable') {
        // Path-based handles fail closed instead of following the old identity.
        await expect(
          store.append({ runId, type: 'run-started' }),
        ).rejects.toThrow(/changed|No such file/);
        await expect(stat(join(root, 'experiment-control'))).rejects.toThrow();
        return;
      }
      await store.append({ runId, type: 'run-started' });

      const originalJournal = await readFile(
        join(moved, 'experiment-control', 'runs.jsonl'),
        'utf8',
      );
      expect(originalJournal).toContain('run-started');
      await expect(stat(join(root, 'experiment-control'))).rejects.toThrow();
    } finally {
      store.close();
      ledger.close();
      await rm(moved, { recursive: true, force: true });
    }
  });

  it('serializes independent store descriptors and rejects incomplete journal records', async () => {
    const { ledger } = await setup();
    const first = ExperimentStore.open(ledger.nativeRoot);
    const second = ExperimentStore.open(ledger.nativeRoot);
    try {
      const study = manifest();
      first.initialize(study, createExperimentSchedule(study));
      await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          (index % 2 === 0 ? first : second).append({
            runId,
            type: 'run-started',
            details: { worker: index },
          }),
        ),
      );
      const events = await first.replay();
      expect(events).toHaveLength(12);
      expect(events.map((event) => event.sequence)).toEqual(
        Array.from({ length: 12 }, (_, index) => index + 1),
      );

      await writeFile(
        join(ledger.root, 'experiment-control', 'runs.jsonl'),
        '{"partial":',
      );
      await expect(second.replay()).rejects.toThrow(
        'Experiment journal is incomplete',
      );

      first.close();
      await expect(first.replay()).rejects.toThrow(
        'Experiment store is closed',
      );
    } finally {
      second.close();
      ledger.close();
    }
  });
});
