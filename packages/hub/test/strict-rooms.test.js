import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import { createStrictRooms, roomKey } from '../src/strict-rooms.js'

// The lease side of a strict room: a room opens through a busy owner until the lease frees up, never
// keeps a lease it could not finish opening, tells the room only about failures that end its lease,
// and hands every lease back on stop.

const DOCUMENT = 'document'
const GENERATION = 3

function journal() {
  const doc = new Y.Doc()
  doc.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')])
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
  doc.destroy()
  return { generation: GENERATION, type: 'vaulter/rich-text', checkpoint, checkpoint_seq: 5, head_seq: 5, tail: [] }
}

const busy = () => Object.assign(new Error('owner_busy'), { code: 'owner_busy' })

/** A strict-rooms worker over a fake backend; `acquire` decides each acquireOwnership answer. */
function worker(t, { acquire, enabled = true, docs = [], release = null }) {
  const acquires = []
  const renewals = []
  const warnings = []
  const rooms = createStrictRooms({
    enabled,
    conf: { maxDocumentBytes: 1 << 20 },
    log: { warn: (...args) => warnings.push(args) },
    backend: {
      acquireOwnership: async (request) => {
        acquires.push(request)
        return acquire(request, acquires.length)
      },
      renewOwnership: async (request) => { renewals.push(request); if (request.release) await release?.(request) },
      nextCommand: async (request) => request.document_id ? { command: null } : { targets: [] },
    },
  })
  const open = (options = {}) => {
    const doc = new Y.Doc()
    docs.push(doc)
    return rooms.open({ document_id: DOCUMENT, generation: GENERATION }, doc, { onFailure: () => {}, ...options })
  }
  t.after(async () => {
    await rooms.stop()
    for (const doc of docs) doc.destroy()
  })
  return { rooms, open, acquires, renewals, warnings }
}

const lease = (request) => request.include_log
  ? { owner_fence: 9, log: journal() }
  : { owner_fence: 9, server_client_id: 2 }

test('a room opens through a busy owner once the lease frees up, on the lease it was given', async (t) => {
  let refusals = 2
  const { open, acquires } = worker(t, {
    acquire: (request) => (request.include_log && !request.owner_fence && refusals-- > 0) ? Promise.reject(busy()) : lease(request),
  })
  const entry = await open()
  assert.equal(entry.fence, 9)
  assert.equal(entry.seq.appliedSeq, 5)
  assert.equal(acquires.filter((request) => request.include_log && !request.owner_fence).length, 3, 'two busy answers, then the lease')
  assert.ok(acquires.every((request) => request.document_id === DOCUMENT && request.generation === GENERATION && typeof request.owner_id === 'string'))
})

test('a room that cannot finish opening hands its lease back and does not retry a refusal other than owner_busy', async (t) => {
  const { open, acquires, renewals } = worker(t, {
    acquire: (request) => request.include_log ? lease(request) : { owner_fence: 9, server_client_id: 0 },
  })
  await assert.rejects(open(), { code: 'invalid_lease' })
  assert.equal(acquires.length, 2, 'one lease and one reservation, no retry')
  assert.equal(renewals.length, 1)
  assert.partialDeepStrictEqual(renewals[0], { document_id: DOCUMENT, generation: GENERATION, owner_fence: 9, release: true })
})

test('a lease without a valid fence or log is refused, and a worker without the strict hub opens nothing', async (t) => {
  const { open } = worker(t, { acquire: (request) => request.include_log ? { owner_fence: 0, log: journal() } : { owner_fence: 0, server_client_id: 2 } })
  await assert.rejects(open(), { code: 'invalid_lease' })
  const disabled = worker(t, { enabled: false, acquire: lease })
  await assert.rejects(disabled.open(), { code: 'strict_hub_required' })
  assert.equal(disabled.acquires.length, 0)
})

test('polling reports a lost lease to the room, and only logs a transient failure', async (t) => {
  let failure = null
  const { open, rooms, warnings } = worker(t, {
    acquire: (request) => (request.after_seq !== undefined && failure) ? Promise.reject(failure) : lease(request),
  })
  const failures = []
  await open({ onFailure: (cause) => failures.push(cause.code) })
  rooms.start()

  failure = Object.assign(new Error('unavailable'), { code: 'room_unavailable' })
  await rooms.wake()
  assert.deepEqual(failures, [])
  assert.equal(warnings.length, 1)

  failure = Object.assign(new Error('stale'), { code: 'stale_owner' })
  await rooms.wake()
  assert.deepEqual(failures, ['stale_owner'])
})

test('stop hands back the lease of every live room', async (t) => {
  const { open, rooms, renewals } = worker(t, { acquire: lease })
  await open()
  rooms.start()
  await rooms.stop()
  assert.equal(renewals.filter((request) => request.release === true && request.owner_fence === 9).length, 1)
})

test('a late poll cannot fence the successor and one worker cannot duplicate its own live lease', async (t) => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  let block = true
  const { open, rooms, renewals } = worker(t, {
    acquire(request) {
      if (request.after_seq !== undefined && block) {
        started.resolve()
        return pending.promise
      }
      return lease(request)
    },
  })
  const failures = []
  const first = await open({ onFailure: (failure) => failures.push(failure.code) })
  await assert.rejects(open(), { code: 'owner_busy' })
  rooms.start()
  const polling = rooms.wake()
  await started.promise
  await rooms.close(first)
  block = false
  const next = await open({ onFailure: (failure) => failures.push(failure.code) })
  pending.reject(Object.assign(new Error('late'), { code: 'stale_owner' }))
  await polling
  await next.poll()
  assert.deepEqual(failures, [])
  assert.equal(renewals.filter(r => r.release).length, 1)
  assert.equal(next.seq.appliedSeq, 5)
})

test('ten unload cycles restore queue and transaction listeners before a fresh admission', async (t) => {
  const docs = []
  const { open, rooms, renewals } = worker(t, { acquire: lease, docs })
  const stopped = rooms.lifecycle()
  rooms.start()
  const idle = rooms.lifecycle()
  for (let index = 0; index < 10; index++) {
    const entry = await open()
    await entry.poll()
    await rooms.close(entry)
    assert.equal(rooms.queueDepth(), 0)
    assert.deepEqual(rooms.lifecycle(), idle)
    assert.equal(docs[index]._observers.get('beforeTransaction')?.size ?? 0, 0)
  }
  assert.equal(renewals.filter(call => call.release).length, 10)
  const next = await open()
  assert.equal(next.seq.appliedSeq, 5)
  assert.equal(docs[10].getXmlFragment('default').length, 1)
  await rooms.stop()
  assert.deepEqual(rooms.lifecycle(), stopped)
  assert.equal(rooms.queueDepth(), 0)
})

test('a late release cannot reuse the successor identity on the same worker', async (t) => {
  const delayed = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let owner = null
  const { open, rooms, renewals, acquires } = worker(t, {
    acquire(request) {
      if (request.include_log && request.owner_fence === undefined) owner = request.owner_id
      return lease(request)
    },
    async release(request) {
      entered.resolve()
      await delayed.promise
      if (request.owner_id === owner) owner = null
    },
  })
  const first = await open()
  const closing = rooms.close(first)
  await entered.promise
  await rooms.close(first)
  const next = await open()
  delayed.resolve()
  await closing
  assert.notEqual(renewals[0].owner_id, acquires.at(-1).owner_id)
  assert.equal(owner, acquires.at(-1).owner_id)
  await next.poll()
})

test('federated room keys isolate identical document_id and generation across tenants, drives, and authorities', async (t) => {
  const keyLocal = roomKey({ authorityId: 'local', tenantId: null, driveId: 'd1', documentId: DOCUMENT, generation: GENERATION })
  const keyCrm = roomKey({ authorityId: 'crm', tenantId: 'tenant-1', driveId: 'd1', documentId: DOCUMENT, generation: GENERATION })
  const keyOtherTenant = roomKey({ authorityId: 'crm', tenantId: 'tenant-2', driveId: 'd1', documentId: DOCUMENT, generation: GENERATION })
  assert.equal(new Set([keyLocal, keyCrm, keyOtherTenant]).size, 3)

  const docs = []
  const leases = new Map()
  const rooms = createStrictRooms({
    enabled: true,
    conf: { maxDocumentBytes: 1 << 20, federatedHub: true, authorityId: 'auth-1' },
    log: { warn: () => {} },
    backend: {
      acquireOwnership: async (request) => {
        if (request.include_log) {
          const fence = (leases.get(request.owner_id) ?? leases.size + 1)
          leases.set(request.owner_id, fence)
          return { owner_fence: fence, log: journal() }
        }
        return { owner_fence: leases.get(request.owner_id), server_client_id: 2 }
      },
      renewOwnership: async () => {},
      nextCommand: async () => ({ command: null, targets: [] }),
    },
  })
  t.after(async () => {
    await rooms.stop()
    for (const doc of docs) doc.destroy()
  })

  const missing = new Y.Doc()
  docs.push(missing)
  await assert.rejects(
    rooms.open({ document_id: DOCUMENT, generation: GENERATION }, missing, { onFailure: () => {} }),
    { code: 'incomplete_room_scope' },
  )

  const docA = new Y.Doc()
  const docB = new Y.Doc()
  docs.push(docA, docB)
  const entryA = await rooms.open(
    { tenantId: 'tenant-a', driveId: 'drive-1', document_id: DOCUMENT, generation: GENERATION },
    docA,
    { onFailure: () => {} },
  )
  const entryB = await rooms.open(
    { tenantId: 'tenant-b', driveId: 'drive-1', document_id: DOCUMENT, generation: GENERATION },
    docB,
    { onFailure: () => {} },
  )
  assert.notEqual(entryA.owner, entryB.owner)
  assert.notEqual(entryA.fence, entryB.fence)
  assert.equal(rooms.lifecycle().live, 2)

  await rooms.close(entryA)
  assert.equal(rooms.lifecycle().live, 1)
  await entryB.poll()
})
