// Cross-platform environment check (Windows, macOS, Linux).
// macOS/Linux users may keep using scripts/check-environment.sh.
import { spawnSync } from 'node:child_process';

const windows = process.platform === 'win32';
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

if (!['win32', 'darwin', 'linux'].includes(process.platform)) {
  fail(`Unsupported host: ${process.platform}. Use Windows, macOS, or Linux.`);
}
const major = process.versions.node.split('.')[0];
if (major !== '24') {
  fail(`Node.js 24 is required (found ${process.version}).`);
}

function found(command, args = ['--version']) {
  // npm is npm.cmd on Windows, which needs a shell; pass one fixed string.
  const result = windows
    ? spawnSync([command, ...args].join(' '), { stdio: 'ignore', shell: true })
    : spawnSync(command, args, { stdio: 'ignore' });
  return !result.error && result.status === 0;
}

if (!found('npm')) fail('Required tool was not found: npm');

if (windows) {
  // The POSIX native addon is not built on Windows, so no compiler, Python
  // or make is needed. The portable Node.js filesystem backend is used.
  console.log(
    `Environment looks ready: Node ${process.version}, Windows (portable filesystem backend; no C++ toolchain needed).`,
  );
  process.exit(0);
}

for (const tool of ['python3', 'make']) {
  if (!found(tool)) fail(`Required build tool was not found: ${tool}`);
}
if (!['c++', 'clang++', 'g++'].some((compiler) => found(compiler))) {
  fail('A C++ compiler (c++, clang++, or g++) is required.');
}
console.log(
  `Environment looks ready: Node ${process.version}, ${process.platform}.`,
);
console.log(
  'The native build will verify Node headers and compiler compatibility.',
);
