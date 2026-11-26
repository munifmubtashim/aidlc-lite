#!/usr/bin/env bash
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

bash scripts/check-environment.sh
npm ci
npm run build
node dist/main.js --help
