# AI-DLC Lite maintenance

These instructions apply to development of the research framework. Experimental workspaces receive only their assigned group protocol from a clean starter checkout outside this repository.

- Follow the ADLC Toolkit for framework changes. Read `.adlc/context/conventions.md`, `.adlc/context/project-overview.md`, and `.adlc/now.md` when present. Resolve vault work records using the toolkit's `core/VAULT-LAYOUT.md`.
- Use the ADLC `spec → architect → implement → review → wrapup` sequence. Validate a specification before coding and pause at each human approval boundary. Reviewers work in a separate, read-only session. Record durable decisions and lessons in the local vault when initialized.
- Framework runtime code is strict TypeScript on Node.js 24. Avoid unnecessary `any`, dependencies, and abstractions. Prefer small readable functions and modules. Explain complex safety-critical logic with meaningful comments. The migrated Python application baseline was retired after final parity and separate approval; Python remains reserved for statistical analysis and documented build-time tools.
- Keep `.adlc/` ignored, locally available, and backed up before repository updates. Follow [the local vault backup guide](docs/local-adlc-vault.md). Never add private approval records, credentials, raw reviewer logs, hidden tests, or real research data to the repository.
- The tracked project policy is `commit+push` for approved work. Create the work item's feature branch from verified `main`, commit approved changes there, and push fast-forward only. Keep hooks enabled and preserve published history and branches. Do not force-push, rebase, amend published commits, or delete branches.
- For `munifmubtashim/aidlc-lite`, the researcher authorizes GitHub CLI to create and update pull requests targeting `main`. Merge only the verified pull request after separate, explicit final human approval and successful required checks. Then synchronize local `main` by fast-forward. This project exception leaves all other toolkit rules and phase approvals in force.
- Read [the implementation plan](docs/implementation-plan.md), [architecture](docs/architecture.md), and [experimental protocol](docs/experimental-protocol.md) before changing framework or run behavior. Implement only the approved milestone and report commands and results actually observed.
- Keep the CLI small. Preserve fair baselines, configurable models, identical independent final evaluation, and all documented researcher approval gates. Do not implement future milestone features early.
- Before changing ledger behavior, run the TypeScript regression suite and historical ledger compatibility fixtures. Final Python parity evidence is preserved in the private REQ-006 vault; the Python application baseline has been retired. Verify file locking and synchronization on supported filesystems; do not infer crash recovery from mocked sync failures.

## Local developer checks

```sh
npm ci
npm run typecheck
npm run lint
npm run format:check
npm test
npm run build
npm audit
```
