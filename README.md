# AI-DLC Lite

![Node.js 24](https://img.shields.io/badge/Node.js-24.x-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)

AI-DLC Lite gives AI-assisted software work a clear paper trail: written requirements and plans, human approval points, evidence-bound decisions, and independent review. It is a small Node.js and TypeScript toolkit that fits into a repository instead of requiring a hosted service.

AI-DLC Lite is licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). It is not published to npm, and npm publication remains disabled.

## What it provides

- A private, append-only ledger for workflow state and approvals.
- Approval records bound to the submitted evidence digest.
- A TypeScript CLI for creating and advancing workflow runs.
- Descriptor-relative filesystem operations and native POSIX locking.
- Optional workflow-controller and local Docker CI modules.
- An optional GitHub Actions provider that remains fail-closed until hosted execution is accepted.

The CLI records decisions and workflow state. It does not write requirements for you, launch AI assistants, or dispatch independent reviewers. Use your AI assistant and repository instructions for the work itself; a person makes the approval decisions.

## Installation & Quickstart

### Prerequisites

- Windows 10/11, macOS, or Linux, with Git, Node.js 24, and npm.
- macOS and Linux only: Python 3, `make`, a C/C++ compiler, and compatible Node headers to build the native addon. Python is used by `node-gyp` during installation; it is not an application runtime dependency. Windows needs no compiler: it uses the portable Node.js filesystem backend instead of the native addon.
- Docker is needed only for the optional local Docker CI provider. GitHub credentials are needed only for the optional remote provider. Neither Docker nor GitHub access is required for the standalone CLI. An AI assistant or paid model account is not required to run the CLI.

Network filesystems are not supported. The native build checks that the compiler and Node headers match the installed Node.js runtime. Windows support uses a portable backend with weaker guarantees than the POSIX addon; see [platform support](docs/developer-guide.md#security-and-platform-support).

### Install from source

```sh
git clone https://github.com/munifmubtashim/aidlc-lite.git
cd aidlc-lite
bash scripts/check-environment.sh
bash scripts/install.sh
```

On Windows (PowerShell or Windows Terminal), or on any platform without bash:

```powershell
git clone https://github.com/munifmubtashim/aidlc-lite.git
cd aidlc-lite
node scripts/install.mjs
npm run smoke
```

`npm run smoke` creates a throwaway ledger, runs `create`, `start`, `submit`, and `status`, and deletes it again.

#### Windows troubleshooting

- **Wrong Node.js version.** The installer requires Node.js 24. If `node -v` shows another version (for example 25), install [nvm-windows](https://github.com/coreybutler/nvm-windows) with `winget install CoreyButler.NVMforWindows`, then run `nvm install 24.14.0` and `nvm use 24.14.0`. Other projects can keep their own version with `nvm use`.
- **`nvm` is not recognized.** Close the terminal and open a new PowerShell with **Run as Administrator**; restart Windows if it is still missing. `nvm use` may need administrator rights.
- **Ledger refused with `validate root`.** On Windows the ledger must be inside `%LOCALAPPDATA%`, for example `"$env:LOCALAPPDATA\aidlc-lite"`. Public folders, USB drives, and synced folders are refused on purpose.
- **`decide` says it needs an interactive terminal.** Run it in PowerShell or Windows Terminal, not Git Bash.

The environment check verifies the host tools. The installer repeats that check, runs `npm ci`, builds the native addon and TypeScript CLI, and prints CLI help. It does not require administrator access. There is no npm installation command; package publication is disabled.

### Use Claude Code or Codex

Open this checkout in Claude Code (`claude`) or Codex. Claude Code reads `CLAUDE.md` and its project skills; Codex reads `AGENTS.md`. Both refer to the same application and workflow documentation. These are static repository integrations: live assistant execution has not been verified, and AI-DLC Lite does not launch either assistant.

For example, ask your assistant:

> Help me add input validation to the task form in this repository. Follow its `AGENTS.md` or `CLAUDE.md` instructions. First draft the requirements, acceptance criteria, design, and task plan. Do not edit application code until I review and approve the inception work. Pause at each human approval gate, stay within the approved scope, and report the commands and results you actually run.

### Create and manage a workflow

Use an absolute ledger directory outside the project, worker, and candidate workspaces. The CLI creates the ledger with private permissions; create its parent first. `create` prints a run ID:

```sh
LEDGER="$HOME/.local/state/aidlc-lite-demo"
mkdir -p "$(dirname "$LEDGER")"
RUN_ID="$(node dist/main.js --ledger "$LEDGER" create --task improve-validation)"
node dist/main.js --ledger "$LEDGER" start --run "$RUN_ID"
node dist/main.js --ledger "$LEDGER" status --run "$RUN_ID"
```

For each gate, place its required evidence under `"$LEDGER/$RUN_ID/<gate>/"`, then submit it. For example, inception requires requirements, acceptance criteria, design, and tasks:

```sh
mkdir -p "$LEDGER/$RUN_ID/inception"
# Add requirements.md, acceptance-criteria.md, design.md, and tasks.md there.
node dist/main.js --ledger "$LEDGER" submit --run "$RUN_ID" --gate inception
node dist/main.js --ledger "$LEDGER" decide --run "$RUN_ID" --gate inception
node dist/main.js --ledger "$LEDGER" permit --run "$RUN_ID" --gate inception
node dist/main.js --ledger "$LEDGER" status --run "$RUN_ID"
```

On Windows PowerShell, the ledger must be inside `%LOCALAPPDATA%` (other locations are refused). Use `$LEDGER = "$env:LOCALAPPDATA\aidlc-lite-demo"` and `$RUN_ID = node dist/main.js --ledger $LEDGER create --task improve-validation`; the other commands are the same.

`decide` requires an interactive terminal (on Windows, PowerShell or Windows Terminal; Git Bash's mintty is not detected as interactive). It displays the evidence digest and prompts a person to approve, request rework, or reject, with comments. `permit` returns the digest only while the decision and evidence remain valid. Continue through construction and release using the same submit, decide, and permit sequence. See the [minimum workflow](docs/minimum-workflow.md) for required evidence and the [developer guide](docs/developer-guide.md) for the full CLI reference.

## How the workflow fits together

```mermaid
flowchart LR
  brief[Change request] --> spec[Requirements and design]
  spec --> gate1{Human approval}
  gate1 --> build[Implement and test]
  build --> review[Independent read-only review]
  review --> gate2{Human approval}
  gate2 --> ci[Optional selected CI provider]
  ci --> release{Human release decision}
```

Approval decisions are stored in the ledger; they are not supplied by an AI agent. Independent review is a separate read-only session and is not launched by this application.

## Claude Code and Codex compatibility

Codex uses the repository's `AGENTS.md`; Claude Code has a root `CLAUDE.md`,
two project skills, and a read-only reviewer definition under `.claude/`.
Both point to the same TypeScript application, workflow documents, and human
approval rules. These repository instructions are static compatibility, not
evidence that live assistant execution has been tested. The app does not launch
an assistant or provide a vendor SDK/plugin. See
[assistant compatibility](docs/assistant-compatibility.md).

## Standalone, Docker, and GitHub Actions

### Standalone CLI

The ledger and approval CLI needs no Docker, GitHub authentication, linked remote repository, GitHub account, or AI subscription.

### Local Docker CI (optional)

The workflow controller can explicitly select the `local-docker` provider for isolated build, test, security checks, staging, smoke tests, and artifact sealing. This is separate from the standalone CLI; Docker is used only when the controller explicitly selects this provider. Provision the pinned runtime from a trusted checkout on macOS with Colima:

```sh
bash scripts/provision-local-ci-runtime.sh
```

The script checks the environment and Colima Docker context, then runs the existing Node.js provisioner. macOS with Colima is the verified worker environment. Linux rootless worker acceptance is deferred; unsupported environments fail closed. See [local CI runtime](docs/local-ci-runtime.md) for provider configuration and limits.

The runtime includes Gitleaks and Semgrep. Scanner freshness metadata is trusted repository metadata, not a signed timestamp, and Docker disk quotas are not enforced.

### GitHub Actions (optional, unaccepted)

A remote provider interface exists, but hosted runner execution is unaccepted and dispatch remains fail-closed. Do not treat mock tests or dispatch acceptance as hosted execution acceptance. Standalone use does not require App credentials. See [GitHub Actions setup and limits](docs/milestone-3-ci-setup.md).

Provider choice is explicit. Credentials never cause automatic provider selection or fallback.

## Architecture and project state

- Node.js 24 and strict TypeScript implement the application.
- The in-tree Node-API addon provides descriptor-relative filesystem operations and POSIX locks.
- The ledger is JSONL; TypeScript validates and replays it, preserving historical v1 and v2 formats.
- File and directory synchronization support the documented durability order; they do not prove recovery from power loss or kernel crashes.
- The ledger path is supplied explicitly with --ledger. Keep it private and separate from candidate workspaces.
- The ignored `.adlc/` directory is a local maintenance vault; it is not part of the application package.
- Templates and developer documentation are separate from ledger state.

See the [architecture](docs/architecture.md) and [platform/security notes](docs/developer-guide.md#security-and-platform-support).

## Project layout

```text
src/                 TypeScript CLI, ledger, workflow, and experiment modules
native/              Node-API filesystem boundary
runtime/local-ci/    Pinned local CI image and security configuration
scripts/              Shell developer entry points and Node build/CI utilities
tests/                TypeScript regression and integration tests
docs/                 Developer, architecture, platform, and CI documentation
templates/            Reusable Markdown artifacts
```

## Development

```bash
bash scripts/dev-check.sh
npm run build
npm audit --audit-level=high
```

The development check covers shell syntax, TypeScript type checking, lint,
formatting, native and TypeScript builds, and tests. The audit contacts the npm
registry.

To provision the verified macOS/Colima local CI image from a trusted checkout,
run `bash scripts/provision-local-ci-runtime.sh`. This reuses the Node.js
provisioner; it does not expose candidate or private files to the build.

The test suite uses synthetic data. Do not put real user data, credentials, hidden evaluation tests, or private evidence in fixtures. Contributions should preserve the filesystem security boundary and human approval rules; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Security and support

The native filesystem boundary supports macOS and Linux. Linux uses kernel-enforced path resolution when supported and fails closed when required primitives are unavailable. macOS initial path resolution assumes a trusted namespace; the project does not claim it can defeat every same-user race during that initial walk. Once opened, protected ledger operations remain anchored to a retained directory descriptor. Windows is supported through the portable Node.js backend with weaker guarantees; see [platform support](docs/developer-guide.md#security-and-platform-support). Network filesystems are not supported.

Approval entries identify the operating-system account and interactive input channel; they cannot prove who is at the keyboard. Back up private ledger data before migrations. Power-loss, kernel-crash, and hardware-failure recovery have not been established. Read the [security and recovery guidance](docs/developer-guide.md#security-and-platform-support) before using the ledger for important records.

## Credits and licensing

The project was informed by AWS AI-DLC workflow materials and by the developer-oriented presentation of the [ADLC Toolkit](https://github.com/shamimfahad/adlc-toolkit). Its README is inspiration only; AI-DLC Lite is independently implemented and is not affiliated with AWS or the ADLC Toolkit. No upstream source or template is claimed as copied.

AI-DLC Lite is licensed under Apache-2.0. The project is not affiliated with AWS or the ADLC Toolkit; see [NOTICE](NOTICE) for attribution details. The package remains `private: true`; npm publication is disabled.
