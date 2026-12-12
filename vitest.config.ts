import { defineConfig } from 'vitest/config';

// POSIX-only suites: the native addon and fs-ext flock (Windows uses the
// portable backend, tested in tests/portable-filesystem.test.ts), the bash
// entry points, and the live GitHub CI acceptance tooling (macOS/Linux only).
const posixOnly =
  process.platform === 'win32'
    ? [
        'tests/native-filesystem.test.ts',
        'tests/filesystem-poc.test.ts',
        'tests/shell-automation.test.ts',
        'tests/experiment/live-ci-acceptance.test.mjs',
      ]
    : [];

export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**', ...posixOnly],
  },
});
