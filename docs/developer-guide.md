# Developer guide

AI-DLC Lite is a Node.js 24 application written in strict TypeScript. The CLI manages workflow runs, evidence submissions, and researcher decisions. It does not automate assistant planning or launch reviewers.

## Install from a source checkout

There is no published npm package. Clone the repository, install the pinned dependencies, and build the native addon and TypeScript output:

```sh
git clone https://github.com/munifmubtashim/aidlc-lite.git
cd aidlc-lite
bash scripts/check-environment.sh
bash scripts/install.sh
```

The standalone workflow does not need GitHub credentials or Docker. Building the Node-API addon requires a C/C++ toolchain, Node headers, and Python for node-gyp. The compiled framework does not use Python at application runtime. The local CI image also uses Python to provision Semgrep, an external security tool.

The shell installer runs `npm ci`, `npm run build`, and the CLI help smoke test.
It uses the checkout root regardless of the caller's current directory. The
package is private and unpublished. No license is selected yet.

See [assistant compatibility](assistant-compatibility.md) for the static
Claude Code and Codex instructions, shared workflow sources, and verification
limits.

## CLI reference

Every command takes a private ledger directory:

```sh
node dist/main.js --ledger /absolute/private-parent/ledger COMMAND
```

The parent directory must exist. Keep the ledger outside candidate and worker workspaces. Commands are:

| Command                        | Purpose                                              |
| ------------------------------ | ---------------------------------------------------- |
| create --task TASK             | Create a run and print its generated ID              |
| start --run ID                 | Move a pending run into progress                     |
| status --run ID                | Replay and print the current state                   |
| submit --run ID --gate GATE    | Archive and submit required gate evidence            |
| decide --run ID --gate GATE    | Prompt the researcher for approve, rework, or reject |
| permit --run ID --gate GATE    | Return the current approved evidence digest          |
| finish --run ID                | Complete a run after its gates                       |
| fail --run ID --reason TEXT    | Record a terminal failure                            |
| exhaust --run ID --reason TEXT | Record a budget-exhaustion stop                      |
| quarantine --digest DIGEST     | Quarantine a damaged evidence archive                |

Gate names are inception, construction, and release. Run IDs are printed by create. Submit gates in order. decide requires an interactive terminal and nonempty comments. The CLI derives approver identity from the operating-system account; it has no unattended approver or decision option.

Example:

```sh
LEDGER="$HOME/.local/state/aidlc-demo"
node dist/main.js --ledger "$LEDGER" create --task sample-change
# Copy the printed run ID into RUN_ID.
node dist/main.js --ledger "$LEDGER" start --run RUN_ID
node dist/main.js --ledger "$LEDGER" status --run RUN_ID
```

## Workflow and evidence

The JSONL event ledger is authoritative. State is replayed and validated under an exclusive advisory lock. Submissions hash required evidence bytes and preserve digest-addressed archives. Decisions bind to the evidence digest; changes or missing archives invalidate affected and downstream approvals. permit checks current evidence and successful synchronization before returning an approved digest.

The CLI records workflow evidence; it does not judge whether test reports are truthful, execute candidate code, create a worker, or launch independent AI reviews. The researcher inspects the evidence and makes the decision.

## Architecture

TypeScript owns CLI parsing, runtime validation, workflow transitions, ledger replay, evidence policy, and errors. The in-tree Node-API addon owns descriptor-relative filesystem operations and POSIX flock. Protected ledger and evidence operations use retained directory descriptors and file/directory synchronization. The ledger reader supports historical v1 events and v2 events, including a v1 prefix followed by v2, and writes v2. It never rewrites old ledgers automatically.

Project architecture, data flow, threat model, and durability limits are in [architecture.md](architecture.md).

## CI providers and experiment support

Standalone workflow use selects no CI provider. The optional experiment controller requires an explicit provider choice; it never chooses based on credentials or silently falls back.

The local Docker provider is verified on macOS with Colima and runs its trusted pipeline, staging, smoke checks, and artifact sealing. Docker is required only when this isolated provider is selected. Linux core functionality remains, but Linux rootless worker acceptance is deferred and fails closed.

The GitHub Actions provider is optional. App authentication and dispatch were observed, but hosted runner execution remains unaccepted; production remote dispatch stays fail-closed. See [local CI runtime](local-ci-runtime.md) and [GitHub Actions setup](milestone-3-ci-setup.md).

Experiment treatment boundaries remain: A receives no automated development CI; B and C receive equivalent local CI; AI-DLC is exclusive to C; hidden final evaluation remains separate. The experimental design is documented in [experimental-protocol.md](experimental-protocol.md). This guide does not authorize research runs.

## Security and platform support

The native boundary supports macOS and Linux local filesystems; network filesystems are unsupported.

Windows uses `src/portable-fs.ts`, a pure Node.js implementation of the same interface, selected automatically (no compiler needed). On macOS/Linux, `AIDLC_FS_BACKEND=portable` runs the test suite against it; outside the test suite (when `VITEST` is unset) the CLI refuses it, so the weaker lock cannot be swapped in by accident. `AIDLC_FS_BACKEND=native` forbids the portable backend. Its guarantees are weaker than the addon's:

- Directory handles are a path plus the directory's file identity. Every operation re-checks that identity and fails closed if the directory was moved or replaced; it does not keep working on the original directory the way a retained descriptor does.
- Windows has no POSIX owner or mode bits, so ownership and privacy cannot be read from `stat`. Instead the ledger must be inside `%LOCALAPPDATA%` (for example `%LOCALAPPDATA%\aidlc-lite`), compared after resolving links and junctions; any other location, such as `C:\Users\Public`, a USB drive, or a synced folder, is refused. `%LOCALAPPDATA%` is per-user by default and is neither roamed nor synced. ACLs are not inspected, so a researcher who loosens permissions on `%LOCALAPPDATA%` by hand is not detected. Inside the ledger, files are reported with a placeholder owner (`-1`, not a real uid) and owner-only mode.
- Ledger locks use an exclusive-share-mode sidecar file (`.events.jsonl.lock`), which Windows releases if the process dies. Shared lock requests are taken exclusively.
- No-replace renames use a hard link for files (NTFS required) and an existence check under the ledger lock for directories.
- Directory sync is a no-op because Node.js cannot open directories on Windows; NTFS journals metadata, but power-loss durability is not claimed.
- The optional local Docker CI provider and its shell scripts are still macOS/Linux only.

Linux uses openat2 resolution constraints where available and fails closed when required primitives are unavailable. macOS initial path resolution assumes a trusted namespace and does not claim protection against every same-user race during that initial walk. Once the ledger root is open, protected operations remain anchored to its retained descriptor.

The researcher account is trusted. POSIX modes and locks coordinate processes but do not defend against a malicious process running as the same user. Approval records identify the OS account and interactive input channel; they cannot prove who is at the keyboard. Do not store hidden tests, credentials, real research data, or candidate-controlled files in the ledger.

Sync failures fail closed for approvals. File and directory sync do not establish recovery from power loss, kernel crash, or hardware failure. Docker disk quotas are not enforced. Scanner update timestamps are trusted repository metadata, not signed timestamps. Hosted GitHub execution remains unaccepted.

Back up a private ledger before any migration. Keep the local .adlc knowledge vault ignored by Git and use the [vault backup guide](local-adlc-vault.md).

## Troubleshooting

- **Native addon does not load:** confirm Node.js 24, Node headers, compiler tools, and Python for node-gyp, then run npm run build.
- **Permission or lock error:** stop concurrent manual access, verify the ledger is private and on a supported local filesystem, and preserve it before recovery.
- **Approval no longer permits:** inspect status and archived evidence; changed evidence requires a fresh submission and decision.
- **Local Docker provider is unavailable:** standalone CLI remains usable. Verify the explicit Colima image and configuration digest using the [runtime guide](local-ci-runtime.md).
- **GitHub dispatch unavailable:** do not switch providers automatically. Hosted execution is unaccepted and remains fail-closed.

## Development and contributions

```sh
bash scripts/dev-check.sh
npm run build
npm test
npm audit
```

`bash scripts/provision-local-ci-runtime.sh` is the trusted administrator-side
entry point for the verified macOS/Colima image. It checks the environment and
Colima context, then delegates to the existing Node.js provisioner.

Tests use synthetic fixtures. Semgrep and secret scanning are part of the project security workflow. Before changing ledger behavior, run the TypeScript regression tests and verify the documented filesystem guarantees on supported platforms. Preserve approval and treatment boundaries. See [CONTRIBUTING.md](../CONTRIBUTING.md) for the contribution workflow.

## Python migration status

The former Python application and test baseline was retired after final Python/TypeScript parity and separate researcher approval. The parity report is preserved in the private REQ-006 vault record. Do not restore the Python CLI or baseline tests as an application dependency.
