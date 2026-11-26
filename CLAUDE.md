# Claude Code project instructions

@AGENTS.md

`AGENTS.md` is the canonical repository policy. Follow it together with the
approved requirement and design for the current work item. Do not create a
parallel workflow or infer approval from a prompt to continue implementation.

- Follow the repository's `spec → architect → implement → review → wrapup`
  phases and stop at each required human approval gate.
- Reuse the TypeScript CLI, ledger, workflow, native filesystem boundary, and
  experiment controller. The CLI records state; it does not make approvals or
  launch assistants.
- Treat the TypeScript workflow/ledger as authoritative state. Follow
  `docs/minimum-workflow.md`; do not track phase or approval state only in
  conversation. CI provider selection stays explicit and never falls back based
  on credentials.
- Keep the three treatments separate: AI-DLC is Group C only; Groups A and B
  must not use AI-DLC planning, decomposition, approval, or reviewer processes.
- Preserve the native Node-API security boundary in `native/fs_boundary.cc`.
  Never replace descriptor-relative operations with Shell or pathname fallbacks.
- Keep `.adlc/`, credentials, hidden evaluation tests, and private evidence out
  of Git and candidate workspaces. Do not run paid models or research without
  explicit authorization.

Use `/framework-maintenance` for an explicitly requested framework change.
Use `/group-c-protocol` only inside an assigned Group C workspace. The
`aidlc-reviewer` subagent is read-only. These files provide static Claude Code
instructions; they do not install a plugin or prove live assistant execution.

Shared product and treatment behavior remains defined by `AGENTS.md`,
`docs/minimum-workflow.md`, `docs/architecture.md`,
`docs/experimental-protocol.md`, `agent-instructions/`, and the TypeScript
implementation. This file should remain a short Claude-specific index to those
sources rather than a second copy of their rules.
