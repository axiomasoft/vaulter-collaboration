# Vaulter Collaboration engineering

Build a lean real-time Yjs collaboration engine for Vaulter. PHP `>=8.5 <8.7`, Laravel 13, PostgreSQL 18.7/19.0, MySQL 9.7, SQLite, Node.js `>=26.13.1`, Hocuspocus 4.9+, Yjs 13.6+, Vue 3.
Keep contracts explicit, wire protocol 2 strict, and locks minimal.

## Find the owner first

1. Check `git status` and worktrees. Preserve unrelated changes.
2. Never read `composer.lock`, `package-lock.json`, or `packages/collaboration/tests/Arch/__snapshots__/surface.json` whole.
3. Package map:
   - `packages/collaboration` (`Vaulter\Collaboration\`): 13 hub routes in `routes/collaboration.php`, DI/config in `Providers/CollaborationRegistrar.php` + `Configuration/CollaborationOptions.php`, persistence/locks/journal in `Persistence/*`, revocation & 4-vector PV in `Revocation/*`.
   - `packages/hub` (`@vaulter/collaboration-hub`): Node Hocuspocus server & room sequencer (`src/room-sequencer.js`).
   - `packages/vue-collaboration` (`@vaulter/vue-collaboration`): Vue 3 collaboration adapter.
   - `packages/collaboration/tests/scenarios.json`: 20 scenario invariants.
4. Read `docs/agents/README.md` for risk-based verification, lock ordering, and ecosystem seams (`../vaulter`, `../vaulter-ai`, `../vaulter-editor-pro`, `../vaulter-sheets`).

## Boundaries

- Never touch `v_documents` or `DocumentStateWriter`/`DocumentStoreRepository` directly (enforced by `tests/Arch/BoundaryTest.php`); all document locks, checkpoints, and pending markers go through `CollaborativeState`.
- Lock order: `T → N → D` (`CollaborativeState::lock()`) → `collaboration_heads FOR UPDATE` → journal/receipts. Never hold DB locks across network/file I/O.
- Keep Hub protocol 2 parity: `X-Vaulter-Collab-Protocol: 2`, Signature V1+V2 (`CollaborationCallResolver::phpToHubHeaders()`), close codes `4409`/`4412`, 4-tuple `permissions_version` (`{drive, node, subject, global}`).
- Stop-rails (`phpstan.neon.dist` + `scripts/ci/stop-cranes.py`): no `DB::transaction()` (use `VaulterDatabase::transaction()`), no `env()` outside `config/*.php`, no `parse_url()`, no session advisory locks, no `Y.UndoManager` on server `Y.Doc`, no JSON round-trip of `Y.Doc`, no AGPL/royalty deps.
- Use `HubProtocol::decodeBoundedBase64()`, `HubProtocol::signedJson()`, `Head::leaseSummary()`, `Head::isCompactionDue()`, `LogSnapshot::toHubPayload()`, and `HostKeyValidator::acceptsTenant()` instead of duplicating them.

## Verify

Follow the risk matrix in `docs/agents/README.md`. Test success, denial, replay, and boundaries.

```bash
python3 scripts/ci/stop-cranes.py --root . && python3 scripts/ci/stop-cranes.py --self-test
composer validate --no-check-publish --no-check-version --strict
composer validate packages/collaboration/composer.json --no-check-publish --no-check-version --strict
composer lint:check && composer analyse && composer refactor:check
composer test -- --parallel
npm run check:hub && npm run test:hub && npm run test:vue && npm run build:vue
node tests/consumer/host-contract.mjs
```
