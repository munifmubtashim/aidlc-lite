# Optional remote GitHub Actions setup

M3-A1 makes local Docker CI the preferred experimental provider and keeps
GitHub Actions optional. Standalone and local-Docker use do not require a
GitHub App, GitHub billing, or remote credentials. See
[the local runtime requirements](local-ci-runtime.md). The remote provider
remains fail-closed until its own acceptance gates pass. Do not place an
installation token in the repository, a candidate workspace, task input, shell
history, or a CI workflow secret.

## Repository setup

1. Bootstrap is complete: PR #5 merged as
   `46eacf30de98b9f35e17d19e39c0e2bff9e093a8`. The trusted workflow and its
   three verifier/attestation scripts are on protected `main`, and GitHub
   reports workflow `Experiment candidate CI` as active. Confirm branch
   protection and restrict updates to the trusted default-branch workflow
   before enabling dispatch. Keep the controller's live-acceptance marker
   false until disposable synthetic acceptance passes.
2. Enable GitHub Actions for the single research task repository used by the
   controller. Install the experiment GitHub App on that repository only.
3. Grant the App only **Contents: read and write**, **Actions: read and write**,
   **Checks: read**, and mandatory **Metadata: read**. Each is required by the
   broker's actual REST operations:

   | Permission           | Use                                                                              |
   | -------------------- | -------------------------------------------------------------------------------- |
   | Contents: read/write | Read the base commit; publish candidate blobs, trees, commit, and immutable ref. |
   | Actions: read/write  | Read workflow/run/job metadata; call `workflow_dispatch`.                        |
   | Checks: read         | Retrieve and validate the trusted attestation Check Run.                         |
   | Metadata: read       | GitHub-required repository metadata access.                                      |

   The separate trusted workflow's `GITHUB_TOKEN` gets Contents: read for its
   trusted checkout and Checks: write only in the attestation job. Candidate
   build/test jobs receive no Actions secrets or write token. Do not grant the
   App Checks: write, Actions administration, Contents administration, or
   organization-wide installation.

4. Protect the default branch and restrict updates to the trusted workflow
   `.github/workflows/experiment-ci.yml`. Do not allow candidate branches to
   alter the trusted default-branch workflow.
5. Keep hidden evaluation tests, evaluator credentials, and final scores out of
   this repository and any repository accessible to the App or the Actions
   job. Candidate build/test jobs use `contents: read`, no Checks permission,
   no repository secrets, no deployment secrets, and checkout with
   `persist-credentials: false`.
   Candidate build and test commands receive only an allowlisted environment
   (`PATH`, an isolated `HOME`, and `CI`), not runner or Actions credentials.
6. Enable workflow dispatch for `experiment-ci.yml` on the protected default
   branch. The controller dispatches against that trusted branch and supplies
   run identity, bounded attempt, pipeline version, workflow identity, and the
   exact candidate ref/SHA/digest.

The result is not accepted from a matching display title alone. A second job
on a fresh GitHub-hosted runner publishes a trusted check-run attestation with
the dispatch identity, exact candidate identity, workflow revision, remote
run/attempt, and candidate-job conclusion. The host broker reads that record
with Checks read and rejects mismatches. Candidate code never executes in the
attestation job and never receives its Checks-write token.

## GitHub App and short-lived token setup

1. In GitHub Developer settings, create a GitHub App restricted to **Only select
   repositories**. Enable the four permissions above and install it only on the
   single research task repository. No webhook events are needed; this workflow
   is manually dispatched. Record the App ID and installation ID (the latter is
   visible on the installation page). Do not use the App client ID in place of
   the App ID.
2. Generate an App private key. In macOS Keychain Access, create a generic
   password item in the `login` keychain with service
   `aidlc-lite-m3-github-app-private-key`, account equal to the numeric App ID,
   and the PEM key as its password. The helper reads it through
   `/usr/bin/security`; it never prints the key. Keep the downloaded key file
   out of the repository and remove the download after securely importing it.
3. Set only the nonsecret configuration in the researcher shell or approved
   local configuration mechanism:

   ```sh
   export AIDLC_GITHUB_APP_ID='<numeric App ID>'
   export AIDLC_GITHUB_INSTALLATION_ID='<numeric installation ID>'
   export AIDLC_GITHUB_OWNER='<repository owner>'
   export AIDLC_GITHUB_REPOSITORY='<repository name only>'
   export AIDLC_GITHUB_WORKFLOW_ID='experiment-ci.yml'
   export AIDLC_GITHUB_DEFAULT_BRANCH='main'
   unset AIDLC_GITHUB_LIVE_ACCEPTED
   ```

   The local researcher setup in this workspace is stored in
   `~/.config/aidlc-lite/m3-github.env` with mode 0600; source it in the
   controller shell when needed. It contains only App/repository identifiers,
   never the PEM or installation token. `AIDLC_GITHUB_ACCEPTANCE_MODE=true` is
   set only on the acceptance command.

4. Install or verify the pinned local scanner with
   `brew install gitleaks` and `gitleaks version`. The acceptance harness
   requires Gitleaks 8.30.1. Make a private executable copy so the scanner
   cannot be replaced through a shared-writable Homebrew directory:

   ```sh
   GITLEAKS_SOURCE="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$(command -v gitleaks)")"
   GITLEAKS_DIR="$(mktemp -d "$HOME/.aidlc-gitleaks.XXXXXX")"
   mkdir -m 700 "$GITLEAKS_DIR/bin"
   cp "$GITLEAKS_SOURCE" "$GITLEAKS_DIR/bin/gitleaks"
   chmod 500 "$GITLEAKS_DIR/bin/gitleaks"
   PATH="$GITLEAKS_DIR/bin:$PATH" gitleaks version
   export PATH="$GITLEAKS_DIR/bin:$PATH"
   ```

   The harness validates the binary version and owner/mode of the executable
   and its parent directories, launches it with an empty environment, and fails
   closed on a different version or unsafe path. It scans the exact temporary
   candidate with redaction enabled before dispatch; finding details and secret
   values are not printed. The scanner does not receive the App token. Run a
   no-dispatch preview first with
   `node scripts/live-ci-acceptance.mjs --scan-only`; it reports the candidate
   digest, path inventory, file/byte counts, and scanner version. Review the
   inventory too: secret scanners are pattern-based and cannot guarantee every
   innocuously named file is secret-free. Remove the private scanner copy with
   `rm -rf "$GITLEAKS_DIR"` after acceptance.

5. With the trusted bootstrap workflow now present on protected `main`, run
   the real acceptance from the repository root after the repository billing
   and branch-protection prerequisites are verified:

   ```sh
   AIDLC_GITHUB_ACCEPTANCE_MODE=true node scripts/run-live-ci-acceptance.mjs
   ```

   The helper reads the PEM from Keychain, creates a short-lived RS256 App JWT
   in memory, and calls `POST /app/installations/{installation_id}/access_tokens`
   with the single repository name and exactly the four required permissions.
   It checks the returned repository, permissions, and expiry, then passes the
   installation token only to the trusted local acceptance process as an
   environment value. It does not print or persist the token, and it rejects a
   pre-set production live-acceptance flag. The acceptance process runs one
   synthetic B and one synthetic C dispatch; candidate commands on GitHub
   receive no App token. No private key or token should be pasted into chat or
   entered as a command-line argument.

   macOS may return a Keychain generic item's binary password data as
   hexadecimal through `security -w`. The local helper accepts raw PEM or
   strict hex-encoded PEM, decodes it in memory, validates that it is an RSA
   private key, and never logs the value.

   The token exchange follows [GitHub's installation-token procedure](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).

## Controller environment

Provide these values only to the researcher-controlled controller process,
using the local secret manager or another approved process environment:

```text
AIDLC_GITHUB_OWNER=<owner>
AIDLC_GITHUB_REPOSITORY=<single research task repository>
AIDLC_GITHUB_WORKFLOW_ID=experiment-ci.yml
AIDLC_GITHUB_DEFAULT_BRANCH=main
AIDLC_GITHUB_INSTALLATION_TOKEN=<short-lived GitHub App installation token>
AIDLC_GITHUB_TOKEN_EXPIRES_AT=<RFC 3339 expiration timestamp>
AIDLC_GITHUB_LIVE_ACCEPTED=true
```

Set `AIDLC_GITHUB_LIVE_ACCEPTED=true` only after the protected workflow,
repository-scoped App installation, dispatch, candidate digest, authenticated
result binding, and worker credential-isolation checks have passed with a
disposable synthetic candidate. The broker remains unavailable without this
explicit acceptance marker; having a token alone does not enable B/C runs.

The controller rejects missing, malformed, or expiring-soon tokens and keeps
the token in its host-side API client. It does not pass it to Docker, worker
environment variables, candidate code, or GitHub Actions. The App installation
token should be minted for the single repository and rotated before expiry.
No credential value belongs in source control or this setup document.

For the initial synthetic acceptance, leave `AIDLC_GITHUB_LIVE_ACCEPTED`
unset/false. After `npm run build`, use the Keychain helper above (or run the
acceptance script with a locally minted, short-lived App token) from the
repository root. The harness
constructs a temporary candidate from tracked working-tree files and an
explicit allowlist of milestone-added files. It rejects ignored/private and
credential configuration files and hidden/final-evaluation paths, and reads
source through the native descriptor-relative no-follow boundary. It dispatches
one synthetic B and one synthetic C run with the same snapshot and pipeline
version. It scans the assembled candidate with Gitleaks 8.30.1 before any
dispatch. It does not invoke a model, start an experiment, or enable controller
dispatch. It removes the temporary snapshot after completion.
Only after both authenticated results and credential-isolation checks pass
should the researcher set `AIDLC_GITHUB_LIVE_ACCEPTED=true`.

Staging is network-isolated and uses only the provider's locally available,
digest-pinned worker image as a Dockerfile base. Remote `ADD`, external base
images, alternate build frontends, and host-network build commands are
rejected. This avoids Docker registry credential use during candidate builds.
Staging bounds CPU, memory, process count, shared memory, candidate context,
and elapsed time; Docker daemon storage has no per-run disk quota, so cleanup
and the VM's overall storage limit remain the disk safeguards.

## Fail-closed checks

Before enabling B/C dispatch, verify that the protected workflow is present on
the default branch, the App is installed only on the selected repository, and
the Actions settings permit manual dispatch. Run the synthetic live-acceptance
procedure against a disposable candidate and confirm the workflow revision,
candidate SHA, candidate content digest, result identity, and worker credential
absence. Until all checks pass, `GitHubActionsBroker.fromEnvironment()` returns
no ready broker and the controller rejects B/C dispatch. Group A remains
available without any CI channel.
