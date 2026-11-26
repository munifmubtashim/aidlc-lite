# Minimum workflow controls

AI-DLC Lite runs on Node.js 24. Build from a trusted source checkout:

```sh
npm ci
npm run build
node dist/main.js --help
```

The native Node-API filesystem/lock addon requires a C/C++ compiler, Node headers, and may require Python through node-gyp during installation. Python is not an application runtime dependency.

## Private ledger

Use an absolute private ledger directory outside candidate workspaces. The parent must exist. The ledger records JSONL events, approval decisions, and evidence archives. Back up any existing ledger before migration or recovery.

```sh
LEDGER=/absolute/private-parent/ledger
node dist/main.js --ledger "$LEDGER" create --task T001
```

Copy the generated run ID from the command output:

```sh
node dist/main.js --ledger "$LEDGER" start --run RUN_ID
node dist/main.js --ledger "$LEDGER" status --run RUN_ID
```

## Gate sequence

The gates are inception, construction, and release. Put the required evidence in the matching run/gate directory before submission.

| Gate         | Required evidence                                                                             |
| ------------ | --------------------------------------------------------------------------------------------- |
| inception    | requirements.md, acceptance-criteria.md, design.md, tasks.md                                  |
| construction | candidate.tar, implementation-log.md, review-report.md, review-report.json, change-summary.md |
| release      | check-evidence.json, image-digest.txt                                                         |

Submit, decide, and permit each gate in order:

```sh
node dist/main.js --ledger "$LEDGER" submit --run RUN_ID --gate inception
node dist/main.js --ledger "$LEDGER" decide --run RUN_ID --gate inception
node dist/main.js --ledger "$LEDGER" permit --run RUN_ID --gate inception
```

decide requires an interactive researcher terminal. It shows the archived evidence path and digest, then asks for approve, rework, or reject plus comments. The CLI uses the current OS account identity and does not accept an unattended approver name. permit returns the digest only while evidence remains valid and ledger synchronization succeeds.

After the required gates, record a terminal outcome with finish, fail, or exhaust. Use quarantine --digest DIGEST only after inspecting a damaged archive and its approval consequences.

## Ledger formats and history

The TypeScript reader accepts historical unversioned v1 and v2 events, including a v1 prefix followed by v2; new events use v2. It does not rewrite old records automatically. Final Python/TypeScript parity was completed before the legacy Python baseline was retired. That evidence is preserved privately; Python tests are not part of current installation or runtime.

For a legacy ledger, stop writes, make and verify a complete backup, confirm archive provenance from researcher records, then follow the documented recovery procedure. If history or provenance is unclear, do not guess; preserve the ledger and request researcher review.

## Research and CI boundary

The experiment controller is separate from these ledger commands. Its provider must be selected explicitly. Standalone use does not require GitHub credentials or Docker. Local Docker CI is available when that isolated provider is selected; hosted GitHub Actions remains unaccepted and fail-closed. Do not infer research approval from using the CLI.
