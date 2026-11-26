# Recovering incomplete evidence captures

Evidence capture writes into a uniquely named `.capture-<id>` directory beneath
the ledger's `evidence` directory. If validation, copying, synchronization, or
publication fails, the workflow closes its owned descriptors and retains that
temporary directory. Automatic recursive cleanup is intentionally unavailable:
the filesystem cannot conditionally remove a name only when it still refers to
the directory previously inspected.

An entry named `.capture-*` is incomplete and is never treated as a published
bundle or as approval evidence. Published bundles use their content digest as
the directory name. A retained capture can consume disk space, and a capture
must not be accepted as a successful submission merely because some expected
files are present.

## Manual recovery

1. Stop ledger workflows and other writers. Confirm no transaction is active
   before inspecting or changing the evidence namespace.
2. List candidate entries with
   `find <ledger>/evidence -maxdepth 1 -type d -name '.capture-*' -print`.
3. Inspect each entry and its files. Copy anything potentially useful to a
   separate protected holding area before considering removal. Compare the
   contents with the active run's gate evidence and verify file hashes; a
   partial archive is not an approved or published bundle.
4. Remove a retained entry only after confirming exclusive control of the
   ledger namespace and deciding it is safe to discard. Do not run a blind
   recursive cleanup command over matching names. If ownership or transaction
   state is unclear, leave the entry in place and ask the researcher or
   administrator to resolve it.
5. Resume workflows only after the evidence directory has been reviewed and
   the ledger remains valid.

This process is intentionally manual. There is no background collector or CLI
command that deletes incomplete evidence directories.
