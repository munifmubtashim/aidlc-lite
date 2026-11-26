# Local experiment CI runtime

Standalone AI-DLC Lite workflows do not open an experiment CI provider and do
not require Docker or GitHub configuration. An experiment manifest must select
`developmentCi.provider` explicitly as `local-docker` or `github-actions`; the
selection, `pipelineVersion`, and 64-character `configurationDigest` are part of
the immutable manifest and are never inferred from credentials. For local
Docker, use the verified provider's `localCiConfigurationDigest`; for remote
GitHub, use the broker's `configurationDigest`. The controller compares the
selected provider's actual configuration to the manifest before B/C dispatch.

## Provisioning boundary

The `local-docker` provider uses the exact digest-pinned image configured for
`DockerIsolationProvider`. Provision or update that image separately from
candidate execution, using a network-enabled trusted administration process.
Candidate containers always use `--network=none`; a missing image input never
enables network access or switches to GitHub Actions.

The configured image must contain:

- Node.js 24, Python 3, C/C++ compilers, `make`, and Node-API headers.
- `/opt/aidlc/npm-cache`, populated for the exact repository
  `package-lock.json` digest. The pipeline copies this cache into bounded
  container tmpfs and runs `npm ci --offline`.
- Gitleaks and Semgrep binaries, a trusted Gitleaks configuration at
  `/opt/aidlc/gitleaks.toml`, and trusted Semgrep rules at
  `/opt/aidlc/semgrep-rules`.
- `runtime/local-ci/security-inputs.json` records the reviewed scanner-input
  update timestamp, pinned versions, and hashes of the checked-in Gitleaks
  configuration and Semgrep rule. Provisioning verifies those values and
  copies the timestamp into `/opt/aidlc/runtime-manifest.json`; rebuilding an
  image does not refresh the timestamp.
- `/opt/aidlc/runtime-manifest.json`, whose JSON object has `version: 1`,
  `profile: "aidlc-local-ci-v1"`, `nodeMajor: 24`, `pythonMajor: 3`,
  `npmCacheLockDigest`, `gitleaksConfigDigest`, and `semgrepRulesDigest` (each
  64 lowercase hex characters), exact `gitleaksVersion: "8.30.1"`, exact
  `semgrepVersion: "1.186.0"`, a digest-pinned `baseImage`, and
  `securityInputsUpdatedAt` (RFC 3339 timestamp). Runtime verification
  recomputes the scanner configuration/rule hashes and rejects a mismatch or
  timestamp older than 30 days.

The provider image must be a verified registry RepoDigest or a local image tag
paired with the exact Docker image config digest in
`DockerProviderConfig.imageDigest`. The provider verifies that image identity
and checks each created container's actual image ID before starting it, so a
locally built image does not need to be pushed to a registry. The controller
verifies runtime inputs before dispatch. A security-input timestamp older
than 30 days, a changed dependency lock, a missing compiler/header/tool, or a malformed
manifest fail closed. The image identity and pipeline command list are
recorded as the provider configuration digest. Rebuild and pin a new image
identity after changing the image, dependency cache, or scanner inputs.

### macOS/Colima provisioning and local acceptance

On a supported macOS workstation, install Node.js 24 and the project
dependencies with `bash scripts/install.sh`. From that project checkout,
select the approved Colima context and run
`bash scripts/provision-local-ci-runtime.sh`. The Shell wrapper validates the
host and Colima context, then calls the existing Node.js build and provisioner.
The provisioner
uses its installed/source package for trusted runtime assets and the current
checkout's `package.json` and `package-lock.json` to seed the dependency cache.
This trusted administration step builds `aidlc-local-ci:node24-v1` from the locally available
`node:24.14.0-bookworm` base digest. Network access is used only in the image
build to seed the exact npm lockfile cache and install the version-pinned
scanner inputs. The Gitleaks release asset is checked against its official
release checksum file. The temporary Docker build context contains only the
package manifests and trusted runtime files; it contains no candidate source,
private evidence, or application/App credentials. Do not run candidate scripts
as part of provisioning.

The provisioning command reports the image config digest and provider
configuration digest. Set those non-secret outputs locally as
`AIDLC_LOCAL_CI_IMAGE=aidlc-local-ci:node24-v1` and
`AIDLC_LOCAL_CI_IMAGE_DIGEST=sha256:<reported-image-digest>`. The immutable
study manifest must use the reported provider configuration digest; never
substitute an environment-derived or guessed value. The provider checks the
tag's image ID and each created container's actual image ID before use.

To run the synthetic production acceptance (no worker model, GitHub dispatch,
or thesis task), first run `npm run build`, then execute
`node scripts/live-ci-acceptance.mjs --local-colima` with the two local image
variables set. The command performs a Gitleaks candidate scan, then uses the
production Colima provider and local lifecycle store for matching B/C success,
an intentional test failure and recovery, offline staging, and artifact
freezing. It refuses to run if production GitHub live acceptance is enabled or
GitHub App credentials are present in the process environment. Candidate
containers still receive no network or host credentials.

Standalone use requires Node.js 24 and the native build prerequisites already
documented by the repository. `npm ci`, `npm run build`, and the existing
standalone CLI/workflow commands do not contact GitHub and do not require
Docker. Docker is required only after an experiment explicitly selects the
local provider. No new `init` command is provided by this milestone.

## Execution contract

The host verifies the candidate snapshot and lockfile digest, then creates one
ephemeral container. The only host bind mount is the candidate, read-only at
`/input`; the container copies it to a size-limited `/workspace` tmpfs. The
workspace tmpfs allows executable mappings so Linux native Node addons from
the offline dependency install can load; this is required for build and test.
`/tmp` remains `noexec`. The container has no network, Docker socket, host
home, credentials, controller store, sibling run, or hidden evaluation material. Root filesystem is
read-only; capabilities are dropped; CPU, memory, process count, output, wall
time, and tmpfs are bounded. The candidate can modify only the disposable
tmpfs copy. The container and host snapshot are removed after completion.

The trusted top-level command sequence is fixed in
`src/experiment/docker-provider.ts`: offline dependency installation using
the image's Node-API headers (`--nodedir=/usr/local`), native
build, Shell syntax validation for the checked-in developer wrappers,
typecheck, lint, format check, project tests/build, Gitleaks, and
Semgrep with image-provided rules. The image manifest and rules are not loaded
from candidate files. Online-only `npm audit` is not reported as a successful
offline container check; it remains part of the researcher-host completion
verification. The scanner-rule update timestamp is recorded by the runtime
manifest from the checked-in trusted metadata, not the image build clock;
actual findings and missing inputs fail the check.

The scanner timestamp and hashes are trusted repository metadata, not a
cryptographic signature or independent timestamp. The 30-day freshness claim
therefore assumes trusted review of changes to the metadata and scanner inputs;
a repository writer able to change both can assert a new date. `npm audit`
requires registry access and is a host-side completion check. The M3-A1 final
retry could not resolve `registry.npmjs.org` (`ENOTFOUND`); the previous
zero-vulnerability result was reused because `package.json` and
`package-lock.json` were unchanged.

Groups B and C use the same provider, command list, image digest, feedback and
limits. Group A receives no CI request/result channel. The Group C AI-DLC
workflow and approval gates remain Group C-only. GitHub Actions is optional
and is selected only by an explicit `github-actions` manifest value.
