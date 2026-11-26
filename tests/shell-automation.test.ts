import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const shellScripts = [
  'scripts/check-environment.sh',
  'scripts/install.sh',
  'scripts/dev-check.sh',
  'scripts/provision-local-ci-runtime.sh',
];

describe('Shell developer automation', () => {
  it('parses every checked-in Shell entry point', () => {
    execFileSync('bash', ['-n', ...shellScripts], { cwd: repositoryRoot });
  });

  it('validates the environment when started outside the checkout', () => {
    const output = execFileSync(
      'bash',
      [`${repositoryRoot}/scripts/check-environment.sh`],
      { cwd: tmpdir(), encoding: 'utf8' },
    );
    expect(output).toContain('Environment looks ready: Node v24.');
  });
});
