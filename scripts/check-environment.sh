#!/usr/bin/env bash
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

case "$(uname -s)" in
  Darwin|Linux) ;;
  *) printf '%s\n' 'This shell script supports macOS and Linux. On Windows run: node scripts/install.mjs' >&2; exit 1 ;;
esac

if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' 'Node.js 24 is required (node was not found).' >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" != 24 ]; then
  printf 'Node.js 24 is required (found %s).\n' "$(node --version)" >&2
  exit 1
fi

for tool in npm python3 make; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf 'Required build tool was not found: %s\n' "$tool" >&2
    exit 1
  fi
done

if ! command -v c++ >/dev/null 2>&1 &&
  ! command -v clang++ >/dev/null 2>&1 &&
  ! command -v g++ >/dev/null 2>&1; then
  printf '%s\n' 'A C++ compiler (c++, clang++, or g++) is required.' >&2
  exit 1
fi

printf 'Environment looks ready: Node %s, npm %s, %s.\n' \
  "$(node --version)" "$(npm --version)" "$(uname -s)"
printf '%s\n' 'The native build will verify Node headers and compiler compatibility.'
