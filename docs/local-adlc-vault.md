# Local ADLC vault backup and restore

The repository ignores the entire `.adlc/` directory. Keep each researcher's vault locally available. It may contain requirements, configuration, approval records, review reports, verification evidence, and milestone history. Store complete backups in researcher-controlled encrypted storage outside this checkout and outside experimental workspaces.

## Back up the vault

Make a backup before switching branches, pulling a change that removes tracked vault files, migrating the vault, or moving to another computer. Also back up after a milestone approval or review. Stop toolkit activity or edits while capturing a backup.

From the repository root, set `backup_root` to an existing directory on approved encrypted storage. These commands use `tar` and `shasum`, and give each backup a unique private directory.

```sh
backup_root=/absolute/path/to/encrypted-backup-storage
umask 077
test -d .adlc && test -d "$backup_root" &&
  backup_dir=$(mktemp -d "$backup_root/aidlc-vault.XXXXXXXX") &&
  tar -czf "$backup_dir/vault.tar.gz" .adlc &&
  (
    cd "$backup_dir" &&
    shasum -a 256 vault.tar.gz > vault.tar.gz.sha256 &&
    shasum -a 256 -c vault.tar.gz.sha256 &&
    tar -tzf vault.tar.gz >/dev/null
  ) &&
  printf 'Verified backup directory: %s\n' "$backup_dir"
```

Keep the archive and checksum together. Record the date and repository commit privately so a restore can be matched to the code. Keep a second copy in a separate approved storage location and periodically test a restore. The checksum checks the archive for accidental changes. The storage and its access controls protect confidentiality.

The experimental approval ledger lives separately at the path passed to `--ledger`. Back it up separately under researcher control, with writes stopped. Keep credentials, hidden evaluator materials, private run data, and reviewer logs out of Git, pull requests, and candidate workspaces.

## Restore and verify

Use an archive you created or received through the approved researcher backup process. Verify it, then extract it to a new private staging directory:

```sh
backup_dir=/absolute/path/to/verified-backup-directory
(
  set -e
  cd "$backup_dir"
  umask 077
  shasum -a 256 -c vault.tar.gz.sha256
  staging=$(mktemp -d ./aidlc-restore.XXXXXXXX)
  tar -xzf vault.tar.gz -C "$staging"
  printf 'Inspect restored vault at %s/%s/.adlc\n' "$PWD" "$staging"
)
```

Check the restored configuration, requirements, approvals, reviews, verification, and milestone history against what you expected. For a checkout without a vault, copy the verified `.adlc/` directory into its root. If a vault already exists, back it up and reconcile the differences before copying files into it. Keep the staging directory private.

The new ignore rule applies to future Git operations. The cleanup removes previously tracked vault files from the index of the maintenance checkout without deleting its local copies. Other existing checkouts may lose their formerly tracked copies when they pull or switch to the cleanup commit. Back up and verify those checkouts first. Earlier Git commits still contain the files that were previously tracked.

## Configure a new maintenance checkout

Restore the local vault if you have one. If you are starting a new vault, initialize it with the toolkit's approved local setup and set `git.mode` to `commit+push` in `.adlc/config.yml`. Keep the rest of the local configuration. The tracked [project instructions](../AGENTS.md) define the repository's policy, including approved feature-branch pushes and the separate human approval required to merge.

The tracked [experimental protocol](experimental-protocol.md), [architecture](architecture.md), [reference analysis](reference-analysis.md), [roadmap](implementation-plan.md), and [workflow guide](minimum-workflow.md) preserve the non-sensitive methodology, upstream revisions, setup, and reproducible commands. Keep future non-sensitive protocol decisions and reproducibility details in `docs/`.
