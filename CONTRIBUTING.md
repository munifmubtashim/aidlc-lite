# Contributing

AI-DLC Lite is maintained with a spec-first workflow. Start from an approved work item and follow the approval gates in AGENTS.md. Do not begin a future milestone or change research behavior without approval.

## Before submitting

- Use Node.js 24 and npm.
- Keep changes focused; preserve strict TypeScript and native filesystem guarantees.
- Add focused synthetic regression tests for behavior changes.
- Preserve historical ledger v1/v2 compatibility.
- Keep private .adlc evidence, credentials, hidden tests, and research data out of Git.
- Preserve experiment treatment boundaries: no automated CI feedback to Group A, equivalent CI for B/C, AI-DLC only in C.

Run:

~~~sh
npm ci
npm run check
npm run build
npm audit
~~~

Semgrep, secret scanning, and local Colima acceptance are required where the change affects those boundaries. Report network failures accurately; do not call an audit pass if the registry could not be reached.

## Pull requests

Work on a feature branch based on verified main. Keep hooks enabled. Do not force-push, rebase published commits, amend published commits, or bypass repository checks. A PR is not a merge approval; request separate human merge approval after required reviews and checks pass.

## License status

The repository does not yet have a LICENSE file. Do not redistribute the project or add a license grant until the researcher has selected and approved a license.
