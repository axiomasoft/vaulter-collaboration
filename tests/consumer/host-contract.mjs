import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as Y from 'yjs'
import { buildConfig, validateConfig } from '../../packages/hub/src/config.js'
import { createStrictRooms, roomKey } from '../../packages/hub/src/strict-rooms.js'
import { roomTokenClaims } from '../../packages/hub/src/tokens.js'

const manifestPath = resolve(import.meta.dirname, '../../contracts/host/v1/module.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

assert.equal(manifest.contract, 'vaulter.host.module/v1')
assert.equal(manifest.module, 'vaulter-collaboration')
assert.equal(manifest.protocolVersion, 2)
assert.deepEqual(manifest.roomKey, ['authorityId', 'tenantId', 'driveId', 'documentId', 'generation'])

// 1. Minimal ports without optional providers (controlRedis, controlPostgres, telemetry).
function makeJournal(generation) {
  const doc = new Y.Doc()
  doc.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')])
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
  doc.destroy()
  return { generation, type: 'vaulter/rich-text', checkpoint, checkpoint_seq: 1, head_seq: 1, tail: [] }
}

const conf = buildConfig({
  NODE_ENV: 'test',
  VAULTER_COLLAB_FEDERATED_HUB: 'true',
  VAULTER_COLLAB_AUTHORITY_ID: 'auth-a',
})
assert.deepEqual(validateConfig(conf), [])

const rooms = createStrictRooms({
  enabled: true,
  conf,
  log: { warn() {} },
  backend: {
    acquireOwnership: async (req) => req.include_log
      ? { owner_fence: 1, log: makeJournal(req.generation) }
      : { owner_fence: 1, server_client_id: 2 },
    renewOwnership: async () => {},
    nextCommand: async () => ({ command: null, targets: [] }),
    settleCommand: async () => ({ seq: 1 }),
    append: async (u) => ({ ok: true, ack: { generation: u.generation, sha256: u.sha256, seq: 1 } }),
  },
})

// 2. Missing context is rejected in federated mode before touching backend.
const docMissing = new Y.Doc()
await assert.rejects(
  rooms.open({ document_id: 'node-1', generation: 0 }, docMissing, { onFailure: () => {} }),
  { code: 'incomplete_room_scope' },
)
docMissing.destroy()

// 3. Context switching isolates rooms with the same document_id and generation.
const docA = new Y.Doc()
const docB = new Y.Doc()
const entryA = await rooms.open(
  { tenantId: 'tenant-a', driveId: 'drive-a', document_id: 'node-1', generation: 0 },
  docA,
  { onFailure: () => {} },
)
const entryB = await rooms.open(
  { tenantId: 'tenant-b', driveId: 'drive-b', document_id: 'node-1', generation: 0 },
  docB,
  { onFailure: () => {} },
)
assert.notEqual(
  roomKey({ authorityId: 'auth-a', tenantId: 'tenant-a', driveId: 'drive-a', documentId: 'node-1', generation: 0 }),
  roomKey({ authorityId: 'auth-a', tenantId: 'tenant-b', driveId: 'drive-b', documentId: 'node-1', generation: 0 }),
)
assert.equal(rooms.lifecycle().live, 2)
await rooms.close(entryA)
assert.equal(rooms.lifecycle().live, 1)
await rooms.close(entryB)
assert.equal(rooms.lifecycle().live, 0)
await rooms.stop()
docA.destroy()
docB.destroy()

// 4. Token claims reject mismatched room address.
const payload = {
  sub: 'u1',
  sub_type: 'user',
  protocol: 'yjs/2',
  state_format: 'yjs-update-v1',
  document_id: 'node-1',
  drive_id: 'drive-a',
  room: 'vaulter.documents.drive-a.node-1.0',
  jti: 'jti-1',
  tenant: 'tenant-a',
  scope: 'write',
  exp: Math.floor(Date.now() / 1000) + 60,
  schema_version: 1,
  generation: 0,
}
const jwt = `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`
assert.ok(roomTokenClaims(jwt, 'vaulter.documents.drive-a.node-1.0'))
assert.equal(roomTokenClaims(jwt, 'vaulter.documents.drive-b.node-1.0'), null)

console.log('host-contract.mjs: OK')
