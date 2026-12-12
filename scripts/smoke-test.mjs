// End-to-end CLI smoke test that runs on Windows, macOS and Linux.
// Usage (after `npm run build`): node scripts/smoke-test.mjs
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const base = await mkdtemp(join(tmpdir(), 'aidlc-smoke-'));
const ledger = join(base, 'ledger');

function cli(...args) {
  const result = spawnSync(
    process.execPath,
    [join(root, 'dist', 'main.js'), '--ledger', ledger, ...args],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    throw new Error(
      `aidlc ${args.join(' ')} failed (${result.status}):\n${result.stdout}${result.stderr}`,
    );
  }
  return result.stdout.trim();
}

try {
  const runId = cli('create', '--task', 'smoke-test');
  cli('start', '--run', runId);
  const inception = join(ledger, runId, 'inception');
  await mkdir(inception, { recursive: true });
  for (const name of [
    'requirements.md',
    'acceptance-criteria.md',
    'design.md',
    'tasks.md',
  ]) {
    await writeFile(join(inception, name), `# ${name}\n\nSmoke test.\n`);
  }
  const digest = cli('submit', '--run', runId, '--gate', 'inception');
  const status = cli('status', '--run', runId);
  console.log(`run ${runId}\nsubmitted ${digest}\n${status}`);
  if (!/^[a-f0-9]{64}$/m.test(digest)) {
    throw new Error('submit did not print an evidence digest');
  }
  // A second process sees the same ledger state.
  if (cli('status', '--run', runId) !== status) {
    throw new Error('status changed between processes');
  }
  console.log(`Smoke test passed on ${process.platform}.`);
} finally {
  await rm(base, { recursive: true, force: true });
}
