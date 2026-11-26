# Assistant compatibility

AI-DLC Lite keeps workflow behavior in the shared TypeScript application,
repository policy, and Markdown role instructions. Assistant-specific files
are short entry points; they do not replace the ledger or create a second
approval system.

## Claude Code

From the checkout, launch Claude Code with `claude`. It reads the root
`CLAUDE.md`, which imports canonical `AGENTS.md` and points to shared workflow
documentation. For an explicitly requested framework change, invoke
`/framework-maintenance`. The `aidlc-reviewer` project subagent has read-only
`Read`, `Glob`, and `Grep` tools. `/group-c-protocol` is restricted to a
workspace explicitly assigned to Group C; never use it for Groups A or B.

Claude Code can follow the shared TypeScript-led workflow and use the same
`aidlc` CLI. The experiment controller and its `GroupCAiDlcEngine` are internal
TypeScript APIs used by the application; they are not directly exposed to
Claude Code as an assistant interface. The product itself does not launch
Claude Code or provide a Claude plugin/SDK. This repository contains static
Claude Code configuration; live Claude Code workflow execution has not been
verified.

## Codex

Open the repository checkout as a project in Codex. Codex reads root
`AGENTS.md`; use its linked shared instructions, approved requirements, and the
same TypeScript CLI and workflow definitions. The existing
`agent-instructions/planner.md`,
`developer.md`, and `reviewer.md` define the Group C experimental roles, not
general instructions for Groups A or B. No separate Codex plugin is required.
Compatibility is based on repository instructions and shared interfaces; no
assistant-specific runtime hook is claimed.

## Shared boundaries

- The TypeScript application owns workflow state and approval validation; a
  person makes each approval decision.
- Group A is ordinary prompt-driven development without automated CI feedback.
- Group B is ordinary prompt-driven development with CI/CD.
- Group C uses AI-DLC Lite with the same CI/CD capabilities as Group B.
- AI-DLC inception, structured decomposition, gates, and reviewer workflows are
  exclusive to Group C.
- Hidden final evaluation tests and private controller data remain outside all
  worker workspaces.

These statements describe checked-in configuration and interfaces. They do not
claim that a live Claude Code or Codex experiment has been run.
