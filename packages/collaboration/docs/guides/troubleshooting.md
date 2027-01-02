# Private add-on reference

## Broadcast / collaboration not connecting {#collaboration}

**Symptom.** The editor loads but real-time sync never connects, or the private channel
auth 403s.

**Why & fix.**

- **The module is off.** The session route answers `404` (or `409 collaboration_unavailable`) until
  `vaulter.modules.collaboration` is `true`; `php artisan vaulter:modules` shows it. With it on and a secret or the hub
  URL missing the application does not boot — `php artisan vaulter:doctor` names the finding (`collaboration.hub_*`).
- **401 from the hub.** The hub's calls need a valid room JWT **and** the HMAC signature of the body. A `401` usually
  means `VAULTER_COLLAB_WEBHOOK_SECRET` differs between Laravel (`vaulter-collaboration.hub.webhook_secret`) and the hub,
  or the clocks differ by more than `hub.timestamp_tolerance`.
- **409 `collaboration_protocol_mismatch`.** The hub and the backend are not on the same release; see
  [Errors](errors.md#collaboration-protocol-mismatch). The hub's `/readyz` shows `protocol: mismatch`.
- **The editor connects but cannot type (read-only).** The hub makes a connection that lacks `?protocol=2` in its URL
  read-only; check the provider's URL. A session with `mode: ro`, an outdated schema or a status `error` is read-only too.
- **Typing stops for every document ("writes stopped").** The hub reached its pending budget, the backend does not
  answer, or the hub is draining: read the `reason` of the hub's `status` message and `collab_writes_stopped`,
  `collab_pending_oldest_seconds` on `/metrics`.
- **`/readyz` is 503 but the hub runs.** It is a readiness check, not liveness: the backend has not answered `2xx` within
  `VAULTER_COLLAB_READY_BACKEND_TTL_MS`, Redis is not ready, or the hub is draining. The body lists the failing check;
  established sessions are not closed by it.
- **`409 document_state_pending`.** Saved edits are in the log but no checkpoint holds them, and the hub could not
  compact them within `drain.restore_deadline`. Start the hub, or run `compact --pending` of the hub image; see
  [Compaction and the pending state](collaboration.md#compaction-and-the-pending-state).
- **`503 collaboration_draining` after re-enabling the module.** The draining flag set by
  `vaulter:collaboration:drain` outlives the activation: run `php artisan vaulter:collaboration:drain --release`.

## Projection loss

When a merged document would lose data in the hub schema, the worker reports `projection_loss` under its
signed lease. The pending marker and acknowledged updates stay in place. Deploy migration `000513` and
the PHP endpoint before upgrading workers. An older worker only logs the refusal.

Run `php artisan vaulter:doctor` and `php artisan vaulter:collaboration:status --json`.
The `collaboration.compaction_refused` warning identifies an affected generation. Status lists refused heads
first and shows `compaction_refusal`, `refused_at` (UTC), `refusal_count` and `refused_through_seq`.
Use `--node=NODE_ID` for one room. Each failed lease counts once. Fix the schema or host projection on all
workers first. A new lease can retry after expiry. A checkpoint covering the refused sequence clears the warning.

If the schema cannot be repaired, pause writers for the affected room. Use the **document_id** from status,
its generation and the refused sequence. The command requires the refused sequence to match the current head.
The default operation creates a private JSON file with the settled content, base64 checkpoint, binding and
ordered base64 updates. Choose an existing private local directory outside the web root and protect the file
as document content.

```sh
php artisan vaulter:collaboration:recover-refused "$DOCUMENT_ID" \
  --generation=3 --through=52 --operator=ops-123 --export=/secure/review.json
```

**Only proceed if losing every pending edit in that generation is acceptable.** The following invocation
makes a fresh export and restores the last settled state. It preserves any settled changes newer than the
last immutable revision by taking a snapshot first.

```sh
php artisan vaulter:collaboration:recover-refused "$DOCUMENT_ID" \
  --generation=3 --through=52 --operator=ops-123 --export=/secure/recovery.json --discard-pending
```

The command never overwrites a file. It rechecks the head after export. Within one transaction it resolves
the discarded range against the unchanged Documents checkpoint, restores the settled revision and verifies
retirement of the old generation. A failed restore rolls back the marker change. The export can remain on disk.
The old log remains subject to normal retired-generation pruning. The application logs `collaboration.refused_exported`
and `collaboration.refused_recovered` with the operator identifier and export SHA-256. Verify the new generation
and settled marker with `status --node=NODE_ID` before reconnecting writers.
