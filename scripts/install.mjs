// Cross-platform installer: node scripts/install.mjs
// Runs the environment check, npm ci, the build, and prints CLI help.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform === 'win32';

function run(command, args) {
  // npm is npm.cmd on Windows, which needs a shell. Pass one command string
  // (all arguments here are fixed) so Node does not warn about shell args.
  const viaShell = windows && command === 'npm';
  const result = viaShell
    ? spawnSync([command, ...args].join(' '), {
        cwd: root,
        stdio: 'inherit',
        shell: true,
      })
    : spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(process.execPath, ['scripts/check-environment.mjs']);
run('npm', ['ci']);
run('npm', ['run', 'build']);
run(process.execPath, ['dist/main.js', '--help']);
