---
name: framework-maintenance
description: Use when the researcher explicitly requests a change to the AI-DLC Lite framework repository.
---

# Framework maintenance

1. Read `AGENTS.md`, the current approved requirement/design, and the relevant
   source and tests. Treat `AGENTS.md` as canonical for Git, security, and
   phase gates.
2. Follow the approved scope and `spec → architect → implement → review →
wrapup` sequence. Stop at every required human approval gate.
   `docs/minimum-workflow.md` and the TypeScript workflow are the shared
   definitions; do not create assistant-specific phase or state logic.
3. Treat the TypeScript workflow/ledger as authoritative state. Do not record
   phase progress only in conversation. The CLI records researcher decisions;
   never approve a gate or choose a CI provider implicitly.
4. Keep application logic in strict TypeScript. Keep descriptor-relative
   filesystem security in the native Node-API implementation; do not substitute
   Shell scripts or pathname reopening.
5. Use the repository's test and verification commands. Report only observed
   results and distinguish static compatibility from live assistant/provider
   acceptance.
6. Do not start experiments, use paid models, publish, or merge without the
   separate required authorization.
