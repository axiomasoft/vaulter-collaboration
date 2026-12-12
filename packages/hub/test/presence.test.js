import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { Server } from '@hocuspocus/server'
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { createPresenceGuard } from '../src/presence.js'

const ROOM = 'vaulter.documents.presence'

function fakeDocument(live) {
  return { hasConnection: (connection) => live.has(connection) }
}

test('awareness states carry the verified principal, whatever the client wrote as its id', async () => {
  const guard = createPresenceGuard()
  const connection = {}
  const document = fakeDocument(new Set([connection]))
  const states = new Map([[7, { user: { id: 'bob', type: 'admin', name: 'Bob', color: '#f00' }, cursor: { anchor: 1 } }], [8, {}]])

  await guard.beforeHandleAwareness({ connection, context: { principal: { type: 'user', id: 'alice' } }, document, states, removedClients: new Set() })

  assert.deepEqual(states.get(7), { user: { id: 'alice', type: 'user', name: 'Bob', color: '#f00' }, cursor: { anchor: 1 } })
  assert.deepEqual(states.get(8), { user: { id: 'alice', type: 'user' } })
})

test('a connection may neither set nor remove an awareness client another live connection owns', async () => {
  const guard = createPresenceGuard()
  const alice = {}
  const mallory = {}
  const live = new Set([alice, mallory])
  const document = fakeDocument(live)
  const call = (connection, id, states, removed = []) => guard.beforeHandleAwareness({
    connection, context: { principal: { type: 'user', id } }, document, states, removedClients: new Set(removed),
  })

  await call(alice, 'alice', new Map([[1, { user: { name: 'Alice' } }]]))
  await assert.rejects(call(mallory, 'mallory', new Map([[1, { user: { name: 'Alice' } }]])), (error) => error.code === 4403)
  await assert.rejects(call(mallory, 'mallory', new Map(), [1]), (error) => error.code === 4403)
  await call(alice, 'alice', new Map([[1, { user: { name: 'Alice' } }]]))

  // Once its connection is gone, a reconnecting provider takes its client id back.
  live.delete(alice)
  const back = {}
  live.add(back)
  await call(back, 'alice', new Map([[1, { user: { name: 'Alice' } }]]))
})

test('removal and disconnect release only the departing connection’s awareness ids', async () => {
  const guard = createPresenceGuard()
  const first = { socketId: 'first' }
  const second = { socketId: 'second' }
  const document = fakeDocument(new Set([first, second]))
  const context = { principal: { id: 'alice', type: 'user' } }
  const update = (connection, ids, removed = []) => guard.beforeHandleAwareness({
    connection, context, document, states: new Map(ids.map(id => [id, {}])), removedClients: removed,
  })
  await update(first, [1, 2])
  await update(first, [], [1])
  guard.onAwarenessUpdate({ document, added: [], updated: [], removed: [1] })
  await update(second, [1])
  guard.onDisconnect({ document, socketId: first.socketId })
  await update(second, [2])
  await assert.rejects(update(first, [1]), { code: 4403 })
})

test('a connection without a verified principal sends no awareness; Redis updates are not checked here', async () => {
  const guard = createPresenceGuard()
  const connection = {}
  await assert.rejects(guard.beforeHandleAwareness({ connection, context: {}, document: fakeDocument(new Set([connection])), states: new Map([[1, {}]]) }), (error) => error.code === 4403)
  await guard.beforeHandleAwareness({ connection: undefined, context: undefined, document: fakeDocument(new Set()), states: new Map([[1, { user: { id: 'x' } }]]) })
})

async function presenceServer() {
  const guard = createPresenceGuard()
  const server = new Server({
    quiet: true,
    port: 0,
    stopOnSignals: false,
    onAuthenticate: async ({ token }) => ({ principal: { type: 'user', id: token } }),
    ...guard,
  })
  server.configuration.port = 0
  await server.listen()
  return server
}

function connect(t, server, token, document = new Y.Doc()) {
  const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.address.port}`, WebSocketPolyfill: WebSocket, maxAttempts: 1 })
  const closes = []
  const provider = new HocuspocusProvider({ websocketProvider: socket, name: ROOM, token, document, onClose: ({ event }) => closes.push(event.reason) })
  provider.attach()
  t.after(() => { provider.destroy(); socket.destroy() })
  return { provider, closes }
}

async function waitFor(predicate, what, ms = 3000) {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

test('through the hub, peers see the verified id and cannot take over another peer\'s cursor', { timeout: 10000 }, async (t) => {
  const server = await presenceServer()
  t.after(() => server.destroy())

  const alice = connect(t, server, 'alice')
  const bob = connect(t, server, 'bob')
  await waitFor(() => alice.provider.isSynced && bob.provider.isSynced, 'both peers synced')

  alice.provider.setAwarenessField('user', { id: 'bob', name: 'Bob' })
  const seen = () => bob.provider.awareness.getStates().get(alice.provider.document.clientID)?.user
  await waitFor(() => seen()?.name === 'Bob', 'bob sees alice\'s presence')
  assert.deepEqual(seen(), { id: 'alice', type: 'user', name: 'Bob' })

  bob.provider.setAwarenessField('user', { name: 'Bob' })
  await waitFor(() => alice.provider.awareness.getStates().get(bob.provider.document.clientID)?.user?.name === 'Bob', 'alice sees bob')

  // Mallory's document reuses Bob's awareness client id: its first awareness update is refused.
  const forged = new Y.Doc()
  forged.clientID = bob.provider.document.clientID
  const mallory = connect(t, server, 'mallory', forged)
  // Each change raises the awareness clock past Bob's, so Yjs would take Mallory's state for Bob's.
  for (let i = 0; i < 10; i++) mallory.provider.setAwarenessField('user', { name: 'Bob', cursor: `elsewhere-${i}` })
  // The provider reports a per-document close with code 1000 and the hub's reason.
  await waitFor(() => mallory.closes.includes('forbidden'), 'mallory closed 4403 forbidden')
  await sleep(50)
  assert.deepEqual(alice.provider.awareness.getStates().get(bob.provider.document.clientID)?.user, { name: 'Bob', id: 'bob', type: 'user' })
})

test('the hub hooks stamp awareness with the principal onAuthenticate verified', async (t) => {
  const { loadedRoom, quietLog } = await import('./support/rooms.js')
  const { createHooks } = await import('../src/index.js')
  const room = await loadedRoom(t)
  const hooks = createHooks({ persistence: room.persistence, backend: { authenticate: async () => ({ allowed: true, mode: 'rw', userId: '1' }) }, log: quietLog })
  const connection = {}
  const states = new Map([[3, { user: { id: 'someone-else', name: 'N' } }]])

  await hooks.beforeHandleAwareness({ connection, context: { principal: { type: 'user', id: '1' } }, document: fakeDocument(new Set([connection])), states, removedClients: new Set() })

  assert.deepEqual(states.get(3).user, { id: '1', type: 'user', name: 'N' })
})

test('a socket shares its awareness limit across documents and recovers capacity after an applied removal or disconnect', async () => {
  let rejected = 0
  const guard = createPresenceGuard(2, () => rejected++)
  const webSocket = {}
  const a = { webSocket }
  const b = { webSocket }
  const da = fakeDocument(new Set([a]))
  const db = fakeDocument(new Set([b]))
  const context = { principal: { type: 'user', id: 'alice' } }
  const send = (connection, document, ids, removedClients = []) => guard.beforeHandleAwareness({
    connection, document, context, states: new Map(ids.map(id => [id, {}])), removedClients,
  })
  await send(a, da, [1])
  await send(b, db, [2])
  await send(a, da, [1])
  await send(a, da, [], [1])
  await assert.rejects(send(b, db, [3]), { code: 4429 })
  assert.equal(rejected, 1)
  guard.onAwarenessUpdate({ document: da, added: [], updated: [], removed: [1] })
  await send(b, db, [3])
  guard.onDisconnect({ document: db, connection: b })
  guard.onDisconnect()
  await send(a, da, [4, 5])
})

test('a local connection can claim a known remote awareness id only after its state disappears', async () => {
  const remote = new Map([[5, {}]])
  const connection = {}
  const document = { awareness: { getStates: () => remote }, getClients: () => new Set() }
  const guard = createPresenceGuard()
  const call = (states, removedClients = []) => guard.beforeHandleAwareness({
    connection, document, states, removedClients, context: { principal: { type: 'user', id: 'alice' } },
  })
  await assert.rejects(call(new Map([[5, {}]])), { code: 4403 })
  await assert.rejects(call(new Map(), [5]), { code: 4403 })
  remote.delete(5)
  await call(new Map([[5, {}]]))
})

test('a first state ignored by Yjs releases its slot after the message finishes', async () => {
  const guard = createPresenceGuard(1)
  const connection = {}
  const active = new Set()
  const document = { getClients: () => active, hasConnection: () => true }
  const send = (id) => guard.beforeHandleAwareness({
    connection, document, context: { principal: { type: 'user', id: 'alice' } }, states: new Map([[id, {}]]),
  })
  await send(7)
  guard.afterHandleMessage({ connection, document })
  await send(8)
  active.add(8)
  guard.afterHandleMessage({ connection, document })
  await assert.rejects(send(9), { code: 4429 })
})

test('two observers see the rebound cursor once and no content change on leave', { timeout: 15000 }, async (t) => {
  const server = await presenceServer()
  t.after(() => server.destroy())
  const peers = ['observer1', 'observer2'].map(id => connect(t, server, id).provider)
  await waitFor(() => peers.every(peer => peer.isSynced), 'observers ready')
  const baseline = peers.map(peer => Y.encodeStateVector(peer.document))
  const cursors = peer => [...peer.awareness.getStates()].filter(([, state]) => state.user?.id === 'author')
  for (const id of [0x80000010, 0x80000011]) {
    const doc = new Y.Doc()
    doc.clientID = id
    const author = connect(t, server, 'author', doc).provider
    await waitFor(() => author.isSynced, 'author ready')
    author.setAwarenessField('user', { name: 'Author' })
    author.setAwarenessField('cursor', { offset: 1 })
    await waitFor(() => peers.every(peer => {
      const current = cursors(peer)
      return current.length === 1 && current[0][0] === id && current[0][1].cursor?.offset === 1
    }), 'one current cursor')
    author.destroy()
    author.configuration.websocketProvider.destroy()
    await waitFor(() => peers.every(peer => cursors(peer).length === 0), 'departed cursor removed')
  }
  assert.deepEqual(peers.map(peer => Y.encodeStateVector(peer.document)), baseline)
})
