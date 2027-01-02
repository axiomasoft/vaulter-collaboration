# Agent Workflow — Vaulter Collaboration

Start with `AGENTS.md` at the repository root.

## Owner & Entrypoint Map

| Area | Path | Responsibility |
| --- | --- | --- |
| Hub HTTP API | `packages/collaboration/routes/collaboration.php`, `src/Http/Controllers/Collaboration/` | 13 signed protocol-2 routes (`authenticate`, `load`, `append`, `renew`, `ownership/*`, `commands/*`, `branches/recover`, `compaction/*`, `checkpoint`, `recheck`) |
| Signatures & protocol | `src/CollaborationCallResolver.php`, `src/Http/Support/HubProtocol.php` | JWT HS256, HMAC v1/v2 (`phpToHubHeaders`), bounded base64, raw signed JSON, 4-tuple `pv` fence |
| Journal & compaction | `src/Persistence/` | `Head`, `LogSnapshot`, `UpdateLog`, `Checkpoint`, `CompactionLeases`, `RefusedRecovery`, `ReceiptRetention`, `BranchRecovery`, `CommandJournal`, `NativeJournal` |
| Revocation & control | `src/Revocation/` | `SessionChecks` (`SessionAccess`, `RecheckReason`), `PermissionVersion` 4-tuple, `ControlTransportDriver`, Redis/PG/HTTP transports |
| Wiring & config | `src/Providers/CollaborationRegistrar.php`, `src/Configuration/CollaborationOptions.php` | Container bindings, config validation, transport selection |
| Hub (Node) | `packages/hub/src/` | Hocuspocus server, room sequencer (`ancestor_version === 1`), compaction worker |
| Vue adapter | `packages/vue-collaboration/src/` | Draft persistence, 401/403/404 handling, `4409` reconnect recovery |
| Ecosystem consumers | `../vaulter`, `../vaulter-ai`, `../vaulter-editor-pro`, `../vaulter-sheets` | Shared contracts (`RoomWriteConflict`, `RoomConflictReason`, `CheckpointConflictReason`, `LogSnapshot`, `CommandSettlementReader`) |

## Change Acceptance Risk Matrix

| Risk class | Commands | Required proof |
| --- | --- | --- |
| Docs & links | `python3 scripts/ci/stop-cranes.py --root .` | Accurate PHP 8.5/8.6, MySQL 9.7, PG 18.7/19.0, 4-tuple PV claims. |
| Local PHP rule / refactor | `composer lint:check && composer analyse && composer refactor:check` + targeted Pest | Net negative/flat `src/` LOC, zero suppressions, green edge/denial tests. |
| `#[Api]` / `#[Spi]` / sibling contracts | `composer test -- --parallel` + affected sibling tests | Backward-compatible `^1.0` strings/constants alongside typed enums. |
| SQL, migrations, locks | `DB_PORT=5432 DB_PARALLEL=8 composer test:pg`, `DB_PORT=3306 DB_PARALLEL=8 composer test:mysql`, `psql -f scripts/ci/unindexed-fks.sql` | Zero skips on PG/MySQL, lock order `T → N → D`, zero unindexed FKs. |
| Auth, revocation, signatures, races | `composer test -- --parallel` + PG serial `ForkRace` scenarios | Cross-tenant denial, tampered v2 does not burn nonce, stale `pv` returns 409. |
| Hub protocol / wire changes | `npm run check:hub && npm run test:hub && bash scripts/collab-e2e.sh` | Protocol-2 header parity, compaction refusal handling, direction checks. |
| Vue adapter | `npm run test:vue && npm run build:vue` | 401 draft freeze, `4409` epoch recovery without leaked queue state. |
| Host contract & stand | `node tests/consumer/host-contract.mjs`, `bash scripts/collab-stand.sh` | Schema `vaulter.host.module/v1` intact. |

## Task Routes

| Task | Entry points |
| --- | --- |
| New hub route | `routes/collaboration.php`, `CollaborationCallResolver::HUB_ROUTE`, `HubProtocol::require()`, controller |
| New conflict / error reason | `RoomConflictReason` / `CheckpointConflictReason`, `CollaborationErrorCode` |
| Persistence / lock / lease | `Persistence/{Head,UpdateLog,Checkpoint,CompactionLeases,BranchRecovery}.php` (`T → N → D` order) |
| Config / transport | `Configuration/CollaborationOptions.php`, `Providers/CollaborationRegistrar.php`, `ControlTransportDriver` |
| Scenario invariant | `packages/collaboration/tests/scenarios.json` |
