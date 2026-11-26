# Implementation roadmap

Milestones 1.5, 2, and 3 are complete and merged. The researcher approved Milestone 4 as the final application-development milestone: TypeScript finalization, developer experience, and stable-release preparation. This replaces the older M4 data-collection row. Research, pilots, data collection, statistical analysis, and thesis work are not authorized; they require a separate decision and are not scheduled by this roadmap.

| Milestone                               | Deliverable                                                                                | Evidence at the approval boundary                                                         | Status                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 0 — Research and planning               | Reference analysis, research architecture, protocols, maintenance instructions             | Verify pinned reference revisions, methodology, and planning decisions                    | Complete                                                                       |
| 1 — Minimum workflow                    | Python state machine, CLI, ledger, approval gates, evidence archive                        | 26 scenarios and accepted PR #1                                                           | Accepted and merged; history retained                                          |
| 1.5 — TypeScript migration              | Strict TypeScript CLI/ledger, native filesystem and lock boundary, v1/v2 compatibility     | Regression suite, parity, native platform verification, independent review                | Complete and merged; legacy Python implementation retired in M4 after approval |
| 2 — Experimental modes                  | Treatment-neutral controller, schedules, isolation, budgets, CI interface                  | Boundary and treatment-separation evidence; macOS/Colima initial worker support           | Complete and merged; Linux rootless acceptance deferred                        |
| 3 — CI/CD                               | Local Docker CI, shared B/C feedback, staging, artifact sealing, optional Actions          | Synthetic Colima acceptance; Group A exclusion; CI/recovery/sealing evidence              | Complete and merged; hosted execution unaccepted/fail-closed                   |
| 4 — Final application                   | Python retirement, clean installation, developer documentation, stable-release preparation | Parity, package/CLI verification, full checks, reviews, exact candidate and release gates | In progress under REQ-006                                                      |
| Future research, separate authorization | Data collection, benchmark tasks, pilots, statistical analysis, validation, thesis work    | Requires a separate approved research plan                                                | Not authorized or started                                                      |

## Milestone 1.5 implementation boundary

The migration changed the framework implementation language, not the approved experimental design. Preserve groups, task controls, independent evaluation, metrics, and budgets. The Python baseline remained until final parity and separate retirement approval; it has now been removed from the current tree while its history and private parity evidence remain preserved.

Use exact dependency pins in package manifests, strict TypeScript, small modules, explicit state transitions, and runtime validation at the CLI/JSON boundary. The native lock adapter is platform-specific. Python may be required by node-gyp at native build time and by Semgrep provisioning, but is not an application runtime dependency.

## Later implementation decisions

- Keep the researcher controller and disposable workers separate. A folder under an unrestricted shared account does not provide isolation.
- Automate only supported, verified Codex and CI interfaces. Use documented researcher-operated steps where usage or approval mechanisms are not reliable.
- Keep approval ledgers, hidden tests, credentials, raw logs, and sensitive results outside candidate-accessible workspaces.
- Pin the AI model and study budgets only after pilot validation and supervisor approval.
- Do not launch the proposed 180-run main study without separate authorization.

## Milestone 3 construction status

REQ-005 is complete and merged to `main` as PR #6 at
`9957e347decbad0544e1077c819c2d26dc156dec` (candidate
`26a652f110e218762494f4b21775939f09cf15c1`). M3-A1 makes standalone use
independent of GitHub; experiments select local Docker or optional GitHub
Actions explicitly. The production Colima acceptance passed on the pinned
runtime; B and C shared the same candidate and pipeline, A received no CI, and
AI-DLC remained exclusive to C. GitHub-hosted execution remains unaccepted and
fail-closed. The fresh `npm audit` retry could not resolve `registry.npmjs.org`;
the earlier zero-vulnerability result was reused because dependency manifests
did not change. Scanner freshness is based on checked-in version/hash/date
metadata and trusted source review; it is not cryptographically signed.
Post-merge checks passed: 123 TypeScript tests (2 optional skips), Python
baseline 26, migration parity, and standalone CLI help. REQ-006 is the final
application milestone; the former M4 metrics-export plan is parked as future
research requiring separate authorization. Do not start research.
