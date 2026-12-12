import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform === 'win32') {
  console.log(
    'Skipping the POSIX native addon on Windows; AI-DLC Lite uses its portable Node.js filesystem backend there.',
  );
  process.exit(0);
}
const configured = process.env.NODE_INCLUDE_DIR;
const nodedir = process.config.variables.nodedir;
const prefix = resolve(dirname(process.execPath), '..');
const candidates = [
  ...(configured ? [resolve(configured)] : []),
  ...(nodedir
    ? [resolve(nodedir, 'include', 'node'), resolve(nodedir, 'include')]
    : []),
  resolve(prefix, 'include', 'node'),
  '/usr/local/include/node',
  '/usr/include/node',
  '/opt/homebrew/include/node',
  '/opt/local/include/node',
  ...(process.env.CPATH ?? '').split(delimiter).filter(Boolean),
];
const includeDir = candidates.find(
  (dir) =>
    existsSync(resolve(dir, 'node_api.h')) &&
    existsSync(resolve(dir, 'js_native_api.h')),
);
if (!includeDir) {
  console.error(
    `Node-API headers not found. Checked:\n${candidates.join('\n')}\nSet NODE_INCLUDE_DIR to the directory containing node_api.h and js_native_api.h.`,
  );
  process.exit(1);
}
const output = resolve(root, 'build/Release/ledger_fs.node');
mkdirSync(dirname(output), { recursive: true });
const darwin = process.platform === 'darwin';
const compiler = process.env.CXX ?? (darwin ? 'clang++' : 'c++');
const args = [
  '-std=c++17',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-fPIC',
  `-I${includeDir}`,
  '-DNODE_GYP_MODULE_NAME=ledger_fs',
  resolve(root, 'native/fs_boundary.cc'),
  '-o',
  output,
];
args.push(
  ...(darwin ? ['-dynamiclib', '-undefined', 'dynamic_lookup'] : ['-shared']),
);
const result = spawnSync(compiler, args, { cwd: root, stdio: 'inherit' });
if (result.error || result.status !== 0) {
  console.error(
    `Native build failed using ${compiler}. Set NODE_INCLUDE_DIR to a Node.js header root.`,
  );
  process.exit(result.status ?? 1);
}
console.log(`Built ${output} against ${includeDir}`);
