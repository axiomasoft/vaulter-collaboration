# Redis or hub outage recovery

- Close new admissions on uncertain storage, Redis connectivity or generation. Fail closed; never switch to a permissive access policy.
- Drain writers through the managed drain procedure. Fence the old generation and stop conflicting hub instances before recovery; an unavailable drain is not a successful drain.
- Recover the authoritative committed update log, checkpoint and receipt/ACK state. Reconcile every acknowledged update against durable storage before reopening rooms. Do not assume an unacknowledged retry failed to commit.
- Verify document version, epoch and generation agree between persisted state, room tokens and the replacement hub. Reject stale tokens and updates; never reinterpret them in a new generation.
- On missing ACKed state or other data loss, keep admission closed, record the loss, restore a verified backup and require clients to resync against the authoritative generation. Do not silently acknowledge lost writes or replay stale buffers into a replacement room.
- Re-run tenant, principal, capability and document access checks on resync. Recovery must never bypass current policy, revocation or expiry.
- Redact JWTs, room tokens, webhook secrets, authorization headers and document payloads from logs, incident tickets and exported diagnostics. Rotate exposed credentials through the documented rotation procedure.
- Reopen only after state reconciliation and current authorization checks succeed. Real Redis/two-hub kill/restart qualification remains owner qualification, including committed ACK recovery and stale-generation rejection.

## Transfer a checkpoint request to another operator

Authorize the operator in the host and pass its current user actor to
`Vaulter\Collaboration\Diagnostics\CheckpointMonitor`. Use the shared persistent cache configured for
`vaulter-collaboration.drain.cache_store`. Keep the request ID, node and generation in the authorized
incident record. The monitor keeps one handoff record per tenant, drive and document. A missing ID after
cache loss stops resume. Reconcile against the incident record before starting another request.

1. Pass only nodes from the operator's project scope into `cards($actor, $nodes)`. Use the returned rows
   for both display and export. Each row requires current View. Keep the system CLI and aggregate backlog
   away from restricted viewers. Never include log payloads, room tokens, connection or lease identities.
2. Render `CheckpointStatusCard` from `@vaulter/vue-collaboration` with the row and `canRequest` reflecting
   the current grant. Bind its request event to the host's checkpoint action. Call
   `request($actor, $node, $id)` outside transactions, initially with a null ID. This requires Edit.
   The monitor records the current generation, confirmed position and operator before waking compaction.
3. On handoff, the next operator refreshes the same card and supplies the recorded ID to take over.
   Retries keep the target and elapsed time. Idle means no outstanding work. Stalled means no observed
   progress for the restore deadline. Check Hub readiness, the drain flag and the compaction worker.
   A changed generation requires a new inspection. Covered closes the original request even if a newer
   tail now needs a separate checkpoint.
4. Keep global drain under deployment control. Disable the card independently to fall back to the
   existing status, checkpoint and drain commands. Enforce the same user and project boundaries on
   every panel refresh, export and action.
