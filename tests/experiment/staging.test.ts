import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotCandidate } from '../../src/experiment/candidate.js';
import {
  materializeCandidate,
  newStagingImageTag,
  validateOfflineDockerfile,
} from '../../src/experiment/staging.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('isolated staging candidate materialization', () => {
  it('rejects registry pulls, remote ADD sources, and host-network build instructions', () => {
    const image = `node@sha256:${'a'.repeat(64)}`;
    expect(() => validateOfflineDockerfile('FROM node:latest', image)).toThrow(
      'only the local digest-pinned provider image',
    );
    expect(() =>
      validateOfflineDockerfile(
        `FROM ${image}\nADD https://example.invalid/data /data`,
        image,
      ),
    ).toThrow('remote ADD');
    expect(() =>
      validateOfflineDockerfile(
        `FROM ${image}\nRUN --network=host echo unsafe`,
        image,
      ),
    ).toThrow('host networking');
    expect(() =>
      validateOfflineDockerfile(
        '# syntax=docker/dockerfile:latest\nFROM ' + image,
        image,
      ),
    ).toThrow('remote build frontend');
    expect(() =>
      validateOfflineDockerfile(`FROM ${image} AS base\nFROM base`, image),
    ).not.toThrow();
  });

  it('preserves candidate bytes and executable mode in a private stage context', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aidlc-stage-test-'));
    roots.push(root);
    const candidateRoot = join(root, 'candidate');
    const destination = join(root, 'stage');
    await mkdir(candidateRoot);
    await writeFile(join(candidateRoot, 'Dockerfile'), 'FROM node:24\n');
    const bytes = Buffer.from([0, 255, 0xc3, 0x28, 10]);
    await writeFile(join(candidateRoot, 'payload.bin'), bytes, { mode: 0o755 });
    const snapshot = await snapshotCandidate(candidateRoot);
    const result = await materializeCandidate(snapshot, destination, {
      dockerfile: 'Dockerfile',
      smokeCommand: ['node', '-e', 'process.exit(0)'],
    });
    expect(await readFile(join(result.root, 'payload.bin'))).toEqual(bytes);
    expect(
      createHash('sha256')
        .update(await readFile(join(result.root, 'payload.bin')))
        .digest('hex'),
    ).toBe(snapshot.files.find((file) => file.path === 'payload.bin')?.sha256);
    expect((await readFile(result.dockerfile, 'utf8')).trim()).toBe(
      'FROM node:24',
    );
  });

  it('rejects tampered content and path traversal before materializing files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aidlc-stage-invalid-'));
    roots.push(root);
    const candidateRoot = join(root, 'candidate');
    await mkdir(candidateRoot);
    await writeFile(join(candidateRoot, 'Dockerfile'), 'FROM node:24\n');
    const snapshot = await snapshotCandidate(candidateRoot);
    const tampered = {
      ...snapshot,
      files: snapshot.files.map((file) => ({
        ...file,
        contentBase64: Buffer.from('FROM node:25\n').toString('base64'),
      })),
    };
    await expect(
      materializeCandidate(tampered, join(root, 'bad'), {
        dockerfile: 'Dockerfile',
        smokeCommand: ['true'],
      }),
    ).rejects.toThrow('Candidate content encoding or hash is invalid');
    expect(newStagingImageTag('a'.repeat(64), snapshot.digest)).toMatch(
      /^aidlc-stage:/u,
    );
  });
});
