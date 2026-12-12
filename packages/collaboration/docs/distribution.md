# Distribution

Realtime co-editing is a commercial add-on (`axiomasoft/vaulter-collaboration`).
It is distributed through a private PHP split and Private Packagist for Vendors, with
`proprietary` Composer metadata and public dependencies at `^1.0`. The associated
`@vaulter/vue-collaboration` package uses `UNLICENSED`, restricted npm access and no
provenance; the `UNLICENSED` hub is a private image-only workspace distributed through
private GHCR. These artifacts have independent release lines. The metapackage has no
require or suggest dependency on the commercial add-on.

The private LICENSE placeholders grant no license. Axioma Studio must supply the separate
commercial agreement and final legal text; third-party licenses remain applicable to
their respective dependencies.


## Qualify a rolling upgrade

Use a disposable stand with its own Compose project, ports, PostgreSQL and Redis. Reserve the previous
and candidate restricted npm tarballs and unpack both without repackaging. Record both package versions,
the SHA-256 of each distributed ES entry, the PHP release tag or exact commit, the PHP runtime and the
Hub image ID. A local image ID is the digest of the local image configuration. For deployment record the
registry manifest digest of the promoted image as well. If the registry digest is absent, the stand report
only identifies a local candidate.

After building dependencies and installing Playwright, supply absolute paths to both unpacked ES files
via `VAULTER_STAND_PREVIOUS_CLIENT` and `VAULTER_STAND_CANDIDATE_CLIENT`. Set
`VAULTER_STAND_PHP_RELEASE` to the exact PHP package revision mounted by the stand. Run
`bash scripts/collab-stand.sh` separately with `VAULTER_STAND_MODE=buffered` and `durable`.
The optional trial exercises two compatible protocol-2 clients on the standard profile. Retain the
`office-client-upgrade` JSON line alongside the run log. The trial uses a legacy generation-keyed
IndexedDB fixture in the same browser origin. It checks the original committed text, generation,
receipt list and head after SIGTERM and restart, checks that the local branch stayed separate, then
writes through the candidate. Keep the strict owner replacement coverage from `scripts/collab-e2e.sh`
as a separate requirement. Stop rollout on an unsupported binding, changed generation, missing receipt
or an unrequested write via the snapshot API.

Before a managed disable, pause command producers and reconcile all running intents under their
existing IDs. Keep the worker online until they settle. Run `vaulter:collaboration:drain` while
the Hub is still available. A running command or an uncovered update blocks removal. If a command
entered during the quiet window, keep producers paused and use `--release` before reconciling and
repeating the drain. Restart with the same consistent database snapshot, including document and
revision payloads, sync states, heads, IDs, receipts, outstanding updates, commands and host outbox.
Reopen an authorized room and compare its generation, checkpoint, head and acknowledged positions.
Retain the rollback trio until reconciliation finishes. Restore the entire compatible snapshot if
the old Hub cannot read the new checkpoint format.
