import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import * as Y from 'yjs'
import { buildConfig, validateConfig } from '../src/config.js'
import { createPersistence, NACK } from '../src/persistence.js'
import { problem, receipt, startMockBackend, virtualTime } from './support/mock-backend.js'
import { clientUpdate, envelope, fakeConnection, loadedRoom, quietLog, ROOM, testConf, writerContext } from './support/rooms.js'

// The two persistence modes (packages/collaboration/docs/guides/collaboration.md#saved-means-a-receipt):
//   buffered (default) — sync before the append, the ack after the commit; pending bytes are
//     bounded per room (stopping only that room, reopening at half budget) and in total (stopping
//     every room, reopening at half budget);
//   durable — the ack after the commit, and while a room's backend calls fail, writes stop for
//     that room and new envelopes are nacked retry:true (the client keeps them); global outage
//     stops every room when multiple rooms hit 503/429/network failures.
// The hub tells connections {"t":"status","mode","writes"} on connect and on every switch.

/** A raw y-protocols update message as Hocuspocus receives it. */
function syncUpdateMessage() {
  const name = Buffer.from(ROOM)

  return new Uint8Array([name.length, ...name, 0, 2, 0])
}

function statuses(connection) {
  return connection.of('status').map((message) => `${message.mode}:${message.writes}`)
}

test('every connection is told the mode and that writes are open when it connects', async (t) => {
  for (const mode of ['buffered', 'durable']) {
    const room = await loadedRoom(t, { conf: { mode } })
    const writer = await room.connect()
    const viewer = await room.connect(writerContext({ mode: 'ro', readOnly: true }))

    assert.deepEqual(writer.of('status'), [{ t: 'status', mode, profile: 'standard', writes: 'open' }])
    assert.deepEqual(viewer.of('status'), [{ t: 'status', mode, profile: 'standard', writes: 'open' }])
    assert.equal(room.persistence.mode, mode)
  }
})

test('buffered: past the room budget writes stop only in that room, and open again once the ledger drained', async (t) => {
  let down = true
  const room = await loadedRoom(t, {
    conf: { mode: 'buffered', pendingRoomBudgetBytes: 10 },
    handlers: { append: (call, n) => (down ? problem(503, 'unavailable') : receipt(call.body, n + 2)) },
  })
  const writer = await room.connect()
  const other = await room.connect()
  const viewer = await room.connect(writerContext({ mode: 'ro', readOnly: true }))
  const first = envelope(clientUpdate(room.document, 'a long enough update'))

  await room.sendEnvelope(writer, first)
  await room.persistence.ledger.flush()

  assert.equal(room.persistence.writesStopped(), false)
  assert.equal(room.persistence.writesStopped(ROOM), true)
  for (const connection of [writer, other, viewer]) {
    assert.deepEqual(statuses(connection), ['buffered:open', 'buffered:stopped'], connection.name)
  }
  assert.equal(writer.readOnly, true, 'Hocuspocus drops a stopped writer\'s sync writes')
  assert.equal(other.readOnly, true)
  assert.equal(viewer.readOnly, false, 'a viewer was never a writer')

  // A new envelope is refused while stopped: the client keeps it and sends it again later.
  const second = envelope(clientUpdate(room.document, 'refused for now'))
  const attempts = room.mock.appends().length
  await room.sendEnvelope(other, second)
  assert.deepEqual(other.of('nack'), [{ t: 'nack', id: second.id, code: NACK.WRITES_STOPPED, retry: true }])
  assert.equal(room.mock.appends().length, attempts)
  assert.equal(room.persistence.ledger.pendingCount(ROOM), 1)

  // A writer that sends a sync write anyway is made read-only for it.
  other.readOnly = false
  await room.persistence.beforeHandleMessage({ connection: other, update: syncUpdateMessage() })
  assert.equal(other.readOnly, true)

  down = false
  await room.persistence.ledger.flush()

  assert.equal(room.persistence.writesStopped(), false)
  assert.deepEqual(writer.of('ack').map((ack) => ack.id), [first.id])
  for (const connection of [writer, other, viewer]) {
    assert.deepEqual(statuses(connection), ['buffered:open', 'buffered:stopped', 'buffered:open'], connection.name)
  }
  assert.equal(writer.readOnly, false)
  assert.equal(other.readOnly, false)
})

test('buffered: the total budget counts every room', async (t) => {
  const room = await loadedRoom(t, {
    conf: { mode: 'buffered', pendingBudgetBytes: 10 },
    handlers: { append: () => problem(503, 'unavailable') },
  })
  const writer = await room.connect()

  await room.sendEnvelope(writer, envelope(clientUpdate(room.document, 'over the total budget')))
  await room.persistence.ledger.flush()

  assert.equal(room.persistence.writesStopped(), true)
  assert.deepEqual(room.persistence.state().writes, 'stopped')
})

test('buffered: below the budget writes stay open while the backend is down; the ack follows its return', async (t) => {
  let down = true
  const room = await loadedRoom(t, { handlers: { append: (call) => (down ? problem(502, 'bad_gateway') : receipt(call.body, 3)) } })
  const writer = await room.connect()
  const message = envelope(clientUpdate(room.document, 'buffered'))

  await room.sendEnvelope(writer, message)
  await room.persistence.ledger.flush()

  assert.equal(room.persistence.writesStopped(), false)
  assert.deepEqual(writer.of('nack'), [{ t: 'nack', id: message.id, code: 'bad_gateway', retry: true }])
  const more = envelope(clientUpdate(room.document, 'still accepted'))
  await room.sendEnvelope(writer, more)
  assert.equal(room.persistence.ledger.pendingCount(ROOM), 2, 'queued behind the first, in order')

  down = false
  await room.persistence.ledger.flush()
  assert.deepEqual(writer.of('ack').map((ack) => ack.id), [message.id, more.id])
})

test('durable: while one room fails, writes stop in that room and a new envelope is nacked retry:true, not queued', async (t) => {
  let down = true
  const room = await loadedRoom(t, {
    conf: { mode: 'durable' },
    handlers: { append: (call, n) => (down ? problem(503, 'unavailable') : receipt(call.body, n + 2)) },
  })
  const writer = await room.connect()
  const first = envelope(clientUpdate(room.document, 'pending'))

  await room.sendEnvelope(writer, first)
  await room.persistence.ledger.flush()

  assert.deepEqual(writer.of('nack'), [{ t: 'nack', id: first.id, code: 'unavailable', retry: true }])
  assert.equal(room.persistence.writesStopped(), false)
  assert.equal(room.persistence.writesStopped(ROOM), true)
  assert.deepEqual(statuses(writer), ['durable:open', 'durable:stopped'])

  const second = envelope(clientUpdate(room.document, 'not accepted now'))
  await room.sendEnvelope(writer, second)
  assert.deepEqual(writer.of('nack').at(-1), { t: 'nack', id: second.id, code: NACK.WRITES_STOPPED, retry: true })
  assert.equal(room.persistence.ledger.pendingCount(ROOM), 1, 'the client keeps the refused one; the ledger keeps the first')

  down = false
  await room.persistence.ledger.flush()
  assert.equal(room.persistence.writesStopped(ROOM), false)
  assert.deepEqual(statuses(writer), ['durable:open', 'durable:stopped', 'durable:open'])

  // The client sends the refused update again, with the same id.
  await room.sendEnvelope(writer, second)
  await room.persistence.ledger.flush()
  assert.deepEqual(writer.of('ack').map((ack) => ack.id), [first.id, second.id])
})

/** A Hocuspocus double whose direct connection hands out the loaded room. */
function withDirectConnections(room) {
  room.instance.openDirectConnection = async () => ({ document: room.document, disconnect: async () => {} })
}

test('durable: a server write returns only after the backend committed it', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const room = await loadedRoom(t, { conf: { mode: 'durable' }, handlers: { append: async (call) => { await gate; return receipt(call.body, 3) } } })
  withDirectConnections(room)
  let settled = false

  const writing = room.persistence.serverWrite(ROOM, (document) => {
    document.getText('t').insert(0, 'server ')
  }, { token: 'jwt-server' }).then((ids) => { settled = true; return ids })
  await sleep(30)
  assert.equal(settled, false, 'not before the commit')

  release()
  const ids = await writing
  assert.equal(ids.length, 1)
  assert.deepEqual(room.mock.appends().map((call) => [call.body.update_id, call.body.origin]), [[ids[0], 'server']])
})

test('durable: a server write the backend refused rejects', async (t) => {
  const room = await loadedRoom(t, { conf: { mode: 'durable' }, handlers: { append: () => problem(422, 'collaboration_update_mismatch') } })
  withDirectConnections(room)

  await assert.rejects(
    room.persistence.serverWrite(ROOM, (document) => { document.getText('t').insert(0, 'x') }, { token: 'jwt-server' }),
    (error) => error.code === 'collaboration_update_mismatch',
  )
})

test('buffered: a server write returns once its update is in the ledger, before the commit', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const room = await loadedRoom(t, { handlers: { append: async (call) => { await gate; return receipt(call.body, 3) } } })
  withDirectConnections(room)

  const ids = await room.persistence.serverWrite(ROOM, (document) => { document.getText('t').insert(0, 'buffered server ') }, { token: 'jwt-server' })

  assert.equal(ids.length, 1)
  assert.equal(room.persistence.ledger.pendingCount(ROOM), 1)
  release()
  await room.persistence.ledger.flush()
  assert.equal(room.persistence.ledger.pendingCount(ROOM), 0)
})

test('a server write is refused while writes are stopped', async (t) => {
  const room = await loadedRoom(t, {
    conf: { mode: 'buffered', pendingRoomBudgetBytes: 10 },
    handlers: { append: () => problem(503, 'unavailable') },
  })
  withDirectConnections(room)
  const writer = await room.connect()
  await room.sendEnvelope(writer, envelope(clientUpdate(room.document, 'fills the budget')))
  await room.persistence.ledger.flush()

  await assert.rejects(room.persistence.serverWrite(ROOM, () => {}), (error) => error.code === NACK.WRITES_STOPPED)
})

test('the mode and the budgets come from the hub config, buffered by default', () => {
  const defaults = buildConfig({ NODE_ENV: 'test' })

  assert.equal(defaults.mode, 'buffered')
  assert.equal(defaults.pendingBudgetBytes, 64 * 1024 * 1024)
  assert.equal(defaults.pendingRoomBudgetBytes, 8 * 1024 * 1024)
  assert.deepEqual(
    [defaults.retryBaseMs, defaults.retryCapMs, defaults.retryMaxAttempts, defaults.retryDeadlineMs, defaults.retryAttemptTimeoutMs],
    [100, 2000, 5, 10_000, 2000],
  )
  assert.equal(buildConfig({ NODE_ENV: 'test', VAULTER_COLLAB_MODE: 'Durable' }).mode, 'durable')
  assert.deepEqual(validateConfig(defaults), [])
  assert.ok(validateConfig(buildConfig({ NODE_ENV: 'test', VAULTER_COLLAB_MODE: 'eventual' })).some((problem) => problem.includes('VAULTER_COLLAB_MODE')))
  assert.ok(validateConfig(buildConfig({ NODE_ENV: 'test', VAULTER_COLLAB_PENDING_BUDGET_BYTES: '0' })).some((problem) => problem.includes('VAULTER_COLLAB_PENDING_BUDGET_BYTES')))
  assert.ok(validateConfig(buildConfig({ NODE_ENV: 'test', VAULTER_COLLAB_RETRY_BASE_MS: '500', VAULTER_COLLAB_RETRY_CAP_MS: '100' })).some((problem) => problem.includes('VAULTER_COLLAB_RETRY_CAP_MS')))
  assert.ok(validateConfig(buildConfig({ NODE_ENV: 'test', VAULTER_COLLAB_RETRY_ATTEMPT_TIMEOUT_MS: '20000' })).some((problem) => problem.includes('VAULTER_COLLAB_RETRY_ATTEMPT_TIMEOUT_MS')))
})

async function multiRoomHub(t, { conf = {}, names = ['vaulter.documents.1.10.0', 'vaulter.documents.1.20.0'], handlers = {} }) {
  const base = new Y.Doc()
  base.clientID = 1613605099
  base.getText('t').insert(0, 'checkpoint')
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  base.destroy()

  const mock = await startMockBackend({
    load: () => ({ status: 200, body: { generation: 0, schema_version: 1, type: 'vaulter/rich-text', state_version: 3, checkpoint, checkpoint_seq: 2, head_seq: 2, content: null, tail: [] } }),
    append: (call, n) => receipt(call.body, n + 2),
    ...handlers,
  })
  t.after(() => mock.close())

  const roomState = new Map()
  const instance = { documents: new Map() }
  const time = virtualTime()
  const persistence = createPersistence({
    backendOptions: mock.backendOptions,
    conf: testConf(conf),
    clock: time.clock,
    sleep: time.sleep,
    log: quietLog,
  })

  for (const name of names) {
    const connections = []
    const document = new Y.Doc()
    t.after(() => document.destroy())
    instance.documents.set(name, { getConnections: () => connections })
    await persistence.onLoadDocument({ documentName: name, document, context: writerContext(), instance })
    const connection = fakeConnection(name)
    connections.push(connection)
    await persistence.connected({ connection, context: writerContext(), documentName: name, socketId: name, instance })
    roomState.set(name, { name, document, connection, connections })
  }

  async function send(name, text) {
    const { document, connection } = roomState.get(name)
    const msg = envelope(clientUpdate(document, text))
    await persistence.onStateless({ connection, documentName: name, document, payload: JSON.stringify(msg), instance })
    return msg
  }

  return { mock, persistence, rooms: roomState, send }
}

test('buffered: per-room budget isolates rooms and reopens at half budget (hysteresis)', async (t) => {
  const [roomA, roomB] = ['vaulter.documents.1.10.0', 'vaulter.documents.1.20.0']
  let failA = true
  let releaseFirstA = false
  const hub = await multiRoomHub(t, {
    conf: { mode: 'buffered', pendingRoomBudgetBytes: 80, pendingBudgetBytes: 1_000_000 },
    names: [roomA, roomB],
    handlers: {
      append: (call, n) => {
        if (call.body.room === roomA) {
          if (failA) return problem(503, 'unavailable')
          if (releaseFirstA) {
            releaseFirstA = false
            return receipt(call.body, n + 2)
          }
          return problem(503, 'unavailable')
        }
        return receipt(call.body, n + 2)
      },
    },
  })

  // Queue two updates in A that together exceed 80 bytes while each alone stays above half (40 bytes) or verify total drop.
  await hub.send(roomA, 'x'.repeat(25))
  await hub.persistence.ledger.flush(roomA)
  await hub.send(roomA, 'y'.repeat(40))
  await hub.persistence.ledger.flush(roomA)

  const pendingAfterTwo = hub.persistence.ledger.pendingBytes(roomA)
  assert.ok(pendingAfterTwo > 80, `expected > 80 pending bytes, got ${pendingAfterTwo}`)
  assert.equal(hub.persistence.writesStopped(), false)
  assert.equal(hub.persistence.writesStopped(roomA), true)
  assert.equal(hub.persistence.writesStopped(roomB), false)
  assert.deepEqual(statuses(hub.rooms.get(roomA).connection), ['buffered:open', 'buffered:stopped'])
  assert.deepEqual(statuses(hub.rooms.get(roomB).connection), ['buffered:open'])

  // Room B continues accepting and committing writes while A is stopped.
  const msgB = await hub.send(roomB, 'healthy write')
  await hub.persistence.ledger.flush(roomB)
  assert.deepEqual(hub.rooms.get(roomB).connection.of('ack').map((ack) => ack.id), [msgB.id])
  assert.deepEqual(statuses(hub.rooms.get(roomB).connection), ['buffered:open'])

  // Drain only the first update in A so pending bytes stay above half budget (40): A stays stopped.
  failA = false
  releaseFirstA = true
  await hub.persistence.ledger.flush(roomA)
  const pendingAfterOne = hub.persistence.ledger.pendingBytes(roomA)
  assert.ok(pendingAfterOne > 40 && pendingAfterOne <= 80, `expected 40 < pending <= 80, got ${pendingAfterOne}`)
  assert.equal(hub.persistence.writesStopped(roomA), true, 'hysteresis keeps room stopped above half budget')

  // Drain the remaining update in A (0 <= 40): A reopens.
  releaseFirstA = true
  await hub.persistence.ledger.flush(roomA)
  assert.equal(hub.persistence.ledger.pendingBytes(roomA), 0)
  assert.equal(hub.persistence.writesStopped(roomA), false)
  assert.deepEqual(statuses(hub.rooms.get(roomA).connection), ['buffered:open', 'buffered:stopped', 'buffered:open'])
})

test('durable: a failing room does not stop or flap healthy rooms, while multi-room 503 stops all rooms', async (t) => {
  const [roomA, roomB, roomC] = ['vaulter.documents.1.10.0', 'vaulter.documents.1.20.0', 'vaulter.documents.1.30.0']
  const failing = new Set([roomA])
  const hub = await multiRoomHub(t, {
    conf: { mode: 'durable' },
    names: [roomA, roomB, roomC],
    handlers: {
      append: (call, n) => (failing.has(call.body.room) ? problem(503, 'unavailable') : receipt(call.body, n + 2)),
    },
  })

  await hub.send(roomA, 'fails in A')
  await hub.persistence.ledger.flush(roomA)
  assert.equal(hub.persistence.writesStopped(), false)
  assert.equal(hub.persistence.writesStopped(roomA), true)
  assert.equal(hub.persistence.writesStopped(roomB), false)
  assert.equal(hub.persistence.writesStopped(roomC), false)

  // Healthy room B commits and does NOT flip room A back open.
  const msgB = await hub.send(roomB, 'ok in B')
  await hub.persistence.ledger.flush(roomB)
  assert.deepEqual(hub.rooms.get(roomB).connection.of('ack').map((ack) => ack.id), [msgB.id])
  assert.equal(hub.persistence.writesStopped(roomA), true)
  assert.deepEqual(statuses(hub.rooms.get(roomA).connection), ['durable:open', 'durable:stopped'])
  assert.deepEqual(statuses(hub.rooms.get(roomB).connection), ['durable:open'])

  // Once a second room also fails with 503, the outage is global and stops idle room C too.
  failing.add(roomB)
  await hub.send(roomB, 'fails in B')
  await hub.persistence.ledger.flush(roomB)
  assert.equal(hub.persistence.writesStopped(), true)
  assert.equal(hub.persistence.writesStopped(roomC), true)
  assert.deepEqual(statuses(hub.rooms.get(roomC).connection), ['durable:open', 'durable:stopped'])

  // Recovery clears the global stop once fewer than 2 rooms show global failure.
  failing.delete(roomB)
  await hub.persistence.ledger.flush(roomB)
  assert.equal(hub.persistence.writesStopped(), false)
  assert.equal(hub.persistence.writesStopped(roomC), false)
  assert.equal(hub.persistence.writesStopped(roomA), true)
})
