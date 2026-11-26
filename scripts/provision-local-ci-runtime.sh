#!/usr/bin/env bash
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

bash scripts/check-environment.sh
if [ "$(uname -s)" != Darwin ]; then
  printf '%s\n' 'Local CI runtime provisioning is approved for macOS with Colima.' >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  printf '%s\n' 'Docker CLI is required for local CI runtime provisioning.' >&2
  exit 1
fi

DOCKER_CONTEXT="${DOCKER_CONTEXT:-colima}"
export DOCKER_CONTEXT
CONTEXT="$(docker context show)"
if [ "$CONTEXT" != colima ]; then
  printf 'Select the approved Colima Docker context (found %s).\n' "$CONTEXT" >&2
  exit 1
fi

npm run build
node scripts/provision-local-ci-runtime.mjs
