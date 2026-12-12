# AI-DLC Lite architecture

## Purpose and scope

AI-DLC Lite is a developer toolkit for spec-driven AI-assisted software work. It maintains a researcher-controlled workflow ledger and also contains separate experimental infrastructure. It is independently implemented and does not claim to implement the complete AWS AI-DLC methodology.

The minimum workflow, experiment controller, treatment controls, and M3 local-first CI are implemented in strict TypeScript. The legacy Python implementation and migrated tests were retired after final compatibility parity and separate researcher approval; its parity evidence remains private. Standalone use needs no CI provider. The optional local Docker provider has passed synthetic production acceptance on macOS/Colima. GitHub Actions remains explicit and optional, but hosted runner execution is unaccepted and fail-closed. Group A gets no automated development CI; B and C receive equivalent local CI; AI-DLC remains exclusive to C.

## Current framework components

```mermaid
flowchart TD
    H[Researcher terminal] --> CLI[Commander CLI]
    CLI --> Z[Zod input validation]
    Z --> W[Workflow operations]
    W --> S[State transition rules]
    W --> L[JSONL ledger and lock]
    W --> E[Evidence hashing and archive]
    L --> P[Private researcher ledger]
    E --> P
    T[Vitest scenarios] --> W
```

| Module            | Responsibility                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `src/state.ts`    | The finite workflow statuses, ordered gates, and terminal statuses.                                                             |
| `src/schemas.ts`  | Runtime checks for untrusted event fields, action names, gates, run IDs, digests, timestamps, and versions.                     |
| `src/evidence.ts` | Required evidence files, digest construction, verified archival copies, and archive matching.                                   |
| `src/locking.ts`  | POSIX advisory lock lifetime using nonblocking retries, plus file/directory synchronization helpers.                            |
| `src/ledger.ts`   | Private ledger checks, v1/v2 replay, state derivation, serialized appends, durable permission prechecks, and legacy provenance. |
| `src/workflow.ts` | High-level commands, approval invalidation, gate order, and quarantine.                                                         |
| `src/cli.ts`      | Commander command parsing, researcher prompts, OS-derived identity, output, and errors.                                         |
| `tests/`          | TypeScript workflow, native filesystem, process-locking, experiment, and local CI regression tests.                             |

The append-only JSONL event log is authoritative. Each command opens the private ledger, acquires an exclusive lock, replays and validates the log, performs one transition, and appends under the same lock. Lock acquisition uses nonblocking kernel attempts and timer-based retry so waiters do not starve filesystem operations in libuv. A corrupted or incomplete log fails closed. Approval and permission decisions are researcher-operated. The agent cannot set an approver field through the CLI.

## Approval and evidence flow

The three ordered gates are inception, construction, and release. Submissions bind the required evidence files to an SHA-256 digest. The ledger records each submission sequence, human decision, comments, OS-derived approver identity, timestamp, and digest. `permit` returns the digest only when the approval is current and the ledger synchronization succeeds. A change or loss of active/archive evidence invalidates that gate and later approvals. Damaged archives are retained under quarantine after related approvals are revoked.

The CLI does not provision an agent workspace, judge the truth of candidate test reports, launch assistants/reviewers, or itself attest a CI result. The separate experiment controller uses explicit worker and CI providers. Researchers inspect the evidence and decide approvals.

## Data and trust boundaries

- Keep the ledger, approval records, raw logs, hidden evaluation suite, credentials, and research results under researcher control outside candidate access.
- The researcher account is trusted. POSIX file modes and an advisory lock protect against other cooperative local processes; the lock is not a defense against a malicious process running as the same researcher.
- The native ledger targets local macOS and Linux filesystems. Windows is supported through the portable Node.js backend, which has weaker guarantees: path-based handles that fail closed when a directory is replaced, ledgers restricted to `%LOCALAPPDATA%` without ACL inspection, sidecar-file locks, and no directory sync. See [security and platform support](developer-guide.md#security-and-platform-support). Network filesystems are not supported or verified.
- Candidate execution occurs only through the separately selected isolated provider; standalone workflow commands do not launch candidate code.
- `.adlc/` is ignored by Git and preserved locally using the procedure in [the vault guide](local-adlc-vault.md).

### Approved Milestone 1.5 directory-identity design

On 2026-11-25 the researcher approved Option A: retain the existing directory-replacement security contract and add a narrow native Node-API boundary for descriptor-relative filesystem access. Path-based Node operations cannot bind a later child open to the directory validated earlier; normalization and repeated metadata checks leave a race. The addon must fail closed when unavailable and must not fall back to vulnerable paths.

Scope is local macOS and Linux filesystems and Node.js 24.x. The addon uses Node-API and descriptor-relative POSIX operations. Native compilation requires build tools and node-gyp may require Python at installation time; Python is not an application runtime. TypeScript owns workflow, schemas, replay, approvals, and error translation. Once opened, directory descriptors prevent ancestor replacement from redirecting protected operations; same-account malicious actions remain outside the threat model.

| Operation                              | Current location/API                                                            | Native mechanism                                                                               | Regression evidence                                      |
| -------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Root validation/open                   | `src/ledger.ts`: `stat`, `realpath`, then `native.openRoot`                     | Linux `openat2`; macOS descriptor walk; `openat`, `mkdirat`, no-follow validation and `fsync`  | Root and ancestor rename/replacement                     |
| Event log and lock                     | `src/ledger.ts`, `src/locking.ts`: retained root and event descriptors          | `openat` relative to retained root; `flock`; descriptor `read`, `write`, and `fsync`           | Replacement during transactions, contention and recovery |
| Legacy metadata                        | `src/ledger.ts`: `native.openChild` beneath retained root                       | No-follow descriptor open, `fstat`, read through retained fd                                   | Metadata replacement and v1/v2 replay parity             |
| Evidence and nested archives           | `src/evidence.ts`: relative paths beneath borrowed root descriptor              | Retained directory fds; `mkdirat`, `openat`, `renameat`, `fstatat`, `fsync`                    | Archive/ancestor replacement, symlinks, cleanup          |
| Temporary files and atomic replacement | `src/evidence.ts`: random temporary directory under retained archive descriptor | Exclusive descriptor-relative create, fd writes, no-replace rename; retain partials on failure | Collision, replacement, partial failure retention        |
| Durability                             | `src/locking.ts`, ledger and evidence descriptor sync                           | `fsync` retained file and directory descriptors                                                | Replacement during sync and sync error handling          |

### Evidence descriptor integration checkpoint

`snapshot`, `preserve`, `matchesBundle`, `exists`, and `quarantineBundle` now take the borrowed `Ledger.nativeRoot` descriptor and validated relative names. They open and close only child descriptors; the borrowed root is never closed by evidence helpers. Evidence bytes are copied and hashed in bounded binary chunks. Temporary bundles are created under the retained `evidence` directory, synchronized, and published with the native no-replace rename operation. Quarantine is descriptor-relative, and successful mutations synchronize the affected directory descriptors.

Evidence filesystem access no longer reopens a ledger path. `src/workflow.ts` still joins `Ledger.root` only to render a path for CLI output and diagnostics. Ledger initialization retains Node path-based `stat`/`realpath` checks to preserve the established parent-component semantics, but the final root is opened or created relative to an opened parent descriptor. Linux resolves that parent with `openat2`; macOS uses the approved descriptor walk and trusted-namespace assumption. When native code creates the root, it synchronizes the new root and its retained parent before returning the handle.

Production evidence handling never recursively deletes an uncertain temporary archive. If capture fails before atomic publication, it closes its owned descriptors, reports the `.capture-…` path, and leaves the incomplete directory for manual recovery. Temporary names are not accepted as published evidence by `exists` or `matchesBundle`. This intentionally trades automatic cleanup for avoiding deletion of a same-name replacement: POSIX has no conditional unlink-by-verified-inode operation. See [evidence recovery](evidence-recovery.md). The native recursive deletion primitive has been removed; ordinary nonrecursive descriptor-relative file and empty-directory removal remain available where required.

The approved initial-resolution assumptions and residual macOS limitation remain as stated above. Once the ledger root descriptor has been opened, event, lock, metadata, evidence, rename, unlink, and synchronization operations remain anchored to that retained identity.

The descriptor-relative implementation, macOS/Linux regression evidence, independent reviews, and Milestone 1.5 release are recorded in the private project vault and merged history.

#### Platform-specific resolution contract (approved 2026-11-25)

The researcher approved retaining Linux and macOS while accepting a platform-specific limitation during initial path resolution. Ordinary Python path behavior is required, including ancestor symlinks and `..`; the final ledger component remains a non-symlink directory. Linux must use kernel-enforced resolution constraints when the running kernel supports them and fail closed when those required primitives are unavailable. macOS may use descriptor-relative traversal only under a trusted-namespace assumption: no hostile same-UID process is racing the initial component walk. macOS must fail closed when concurrent mutation is detected, but must not claim resistance to every race during initial resolution.

On macOS, the descriptor walker uses the platform's `MAXSYMLINKS` limit and no-follow component opens. Linux delegates link-depth enforcement to `openat2` and the running kernel. On both platforms, once the validated root descriptor is established, event replay/append, lock acquisition/release, metadata, evidence, rename/unlink, and synchronization stay anchored to that retained directory identity. No pathname fallback is allowed. Linux and macOS initial-resolution guarantees are platform-specific and are not claimed to be equivalent.

## Technology stack

The application runtime is Node.js 24 and strict TypeScript. Commander.js parses commands, Zod validates external values, and Vitest, ESLint, and Prettier provide local verification. Production descriptor-relative filesystem and POSIX lock operations use the in-tree Node-API addon; `fs-ext` remains only in the filesystem proof-of-concept test. The former Python application and migrated tests were retired after final parity approval. node-gyp may require Python during native installation, and the local CI image uses Python to provision external Semgrep; neither is an application runtime dependency.

The `scripts/*.sh` entry points validate the host and orchestrate existing
Node.js install, check, and trusted Colima provisioning utilities. They are not
part of the security boundary. Descriptor-relative path resolution, ledger
operations, locking, and durability remain implemented by TypeScript calling
the native Node-API code in `native/fs_boundary.cc`.

Fastify, PostgreSQL, Prisma, benchmark tasks, and statistical analysis are research-only possibilities. They are not application dependencies and require separate research authorization.

## Planned components

| Milestone                                         | Planned responsibility                                                                                                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2                                                 | Experimental controller, treatment separation, budgets, and initial macOS/Colima worker boundary. Linux rootless worker acceptance remains deferred.                                               | Complete and merged       |
| 3                                                 | Local-first Docker CI, shared B/C feedback, staging, and artifact sealing; optional hosted Actions remains unaccepted and fail-closed.                                                             | Complete and merged       |
| 4                                                 | Final application construction: retire the approved legacy Python baseline, improve clean installation and developer documentation, and prepare a stable release candidate. No research execution. | In progress under REQ-006 |
| Future research (requires separate authorization) | Data collection, benchmark tasks, pilots, statistical analysis, validation, and thesis activities.                                                                                                 | Not authorized or started |

The simplified lifecycle, three-group research design, primary and secondary comparisons, fairness controls, and outcome definitions remain as stated in [the experimental protocol](experimental-protocol.md).

The Milestone 2 Docker provider limits CPU, memory, process count, temporary
storage, output capture, and elapsed run time. Its retained writable workspace
is a host bind mount without a disk quota; a worker can consume available space
in the configured private workspace filesystem. The approved M2 budget does
not define a disk limit, so the provider does not claim to enforce one.

The researcher approved macOS/Colima as the initial supported Milestone 2
worker environment on 2026-11-26. Linux core functionality remains supported.
The Linux Docker provider continues to require rootless mode, seccomp, the
expected user socket, a pinned image, and a passing runtime boundary probe;
unsupported or unverified configurations fail closed. Positive Linux
rootless-provider acceptance is deferred to a separate verification task and
is not claimed by Milestone 2.
