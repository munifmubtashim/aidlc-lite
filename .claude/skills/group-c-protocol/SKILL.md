---
name: group-c-protocol
description: Use only in a clean, explicitly assigned Group C experimental workspace.
---

# Group C protocol

This skill is restricted to Group C. Before use, confirm the workspace's
assigned treatment from its authorized run instructions. If it is Group A or B,
do not use this skill or any AI-DLC workflow mechanism.

- Follow the shared Group C role instructions and approved task inputs. Do not
  expose controller state, sibling runs, credentials, or hidden final
  evaluation tests.
- Keep inception, structured task decomposition, human approval gates, and
  independent review within the approved Group C protocol.
- Use the shared TypeScript AI-DLC workflow/controller and ledger interfaces;
  including the Group C-only `GroupCAiDlcEngine` in
  `src/experiment/aidlc-engine.ts`; do not create an assistant-specific
  parallel engine or approval store.
- Use the shared CI/CD request and feedback interfaces with the same pipeline
  capabilities as Group B. Provider selection remains explicit and
  credential-independent.
- Do not make approval decisions. Hand evidence to the researcher at each
  approval boundary.
- Do not add CI capability or feedback that differs from Group B. Group A
  receives no automated development CI feedback.
- Record implementation evidence and changes using the assigned workspace
  conventions. Do not begin research activity beyond the assigned synthetic
  task.
