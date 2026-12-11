import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { TiptapTransformer } from '@hocuspocus/transformer'
import { publishCheckpoint } from '../src/backend.js'
import { buildConfig, validateCompactConfig, validateConfig } from '../src/config.js'
import { createControlChannel, parseControlMessage, signControl } from '../src/control.js'
import { extensionsForWithExtras, FIELD, lostAttributes } from '../src/schema.js'
import { createWorker } from '../src/worker.js'
import { startMockBackend, virtualTime } from './support/mock-backend.js'
import { eventually, loadedRoom, testConf, writerContext } from './support/rooms.js'

const quietLog = Object.freeze({ error: () => {}, warn: () => {}, info: () => {} })

test('publishCheckpoint parses revision_id and persistence.broadcastCheckpoint delivers it to open matching rooms', async (t) => {
  const room = await loadedRoom(t)
  const peer = await room.connect(writerContext({ userId: '2' }), 'peer-2')
  const first = await room.connect(writerContext({ userId: '1' }), 'peer-1')

  const mock = await startMockBackend({
    checkpoint: () => ({ status: 200, body: { checkpoint_version: 4, marker_cleared: true, revision_id: 'rev-123' } }),
  })
  t.after(() => mock.close())

  const answer = await publishCheckpoint({
    document: '42',
    generation: 0,
    protocol: 'yjs',
    stateFormat: 'yjs-update-v1',
    schemaVersion: 1,
    type: 'vaulter/rich-text',
    leaseToken: 'tok',
    coveredFrom: 0,
    coveredThrough: 2,
    expectedCheckpointVersion: 3,
    state: Buffer.from('s').toString('base64'),
    content: { type: 'doc', content: [] },
  }, mock.backendOptions)

  assert.equal(answer.ok, true)
  assert.equal(answer.revisionId, 'rev-123')

  const delivered = room.persistence.broadcastCheckpoint({
    document: '42',
    generation: 0,
    revisionId: answer.revisionId,
    checkpointVersion: answer.checkpointVersion,
    coveredThrough: 2,
  })
  assert.equal(delivered, 1)

  const expectedFrame = {
    t: 'checkpoint',
    g: 0,
    seq: 2,
    checkpoint_version: 4,
    revision_id: 'rev-123',
  }
  assert.deepEqual(first.of('checkpoint'), [expectedFrame])
  assert.deepEqual(peer.of('checkpoint'), [expectedFrame])

  const wrongGen = room.persistence.broadcastCheckpoint({
    document: '42',
    generation: 1,
    revisionId: 'rev-124',
    checkpointVersion: 5,
    coveredThrough: 3,
  })
  assert.equal(wrongGen, 0)
})

test('onStateless relays valid seen frames to other authenticated peers and rejects oversized or stale frames', async (t) => {
  const room = await loadedRoom(t)
  const sender = await room.connect(writerContext({ userId: '1' }), 'sender')
  const recipient = await room.connect(writerContext({ userId: '2' }), 'recipient')

  await room.sendEnvelope(sender, { t: 'seen', g: 0, sv: Buffer.from([1, 2, 3]).toString('base64') })
  assert.deepEqual(sender.of('seen'), [], 'sender does not receive its own seen relay')
  assert.deepEqual(recipient.of('seen'), [{
    t: 'seen',
    g: 0,
    sv: Buffer.from([1, 2, 3]).toString('base64'),
    from: '1',
  }])

  // Wrong generation
  await room.sendEnvelope(sender, { t: 'seen', g: 9, sv: Buffer.from([1]).toString('base64') })
  assert.equal(recipient.of('seen').length, 1)

  // Oversized (> 1 KiB)
  await room.persistence.onStateless({
    connection: sender,
    documentName: 'vaulter.documents.1.42.0',
    document: room.document,
    payload: JSON.stringify({ t: 'seen', g: 0, sv: 'A'.repeat(1025) }),
    instance: room.instance,
  })
  assert.equal(recipient.of('seen').length, 1)
})

test('compaction_wakeup control signal parses cleanly and wakes a sleeping compaction worker', async (t) => {
  assert.deepEqual(parseControlMessage(JSON.stringify({ v: 1, type: 'compaction_wakeup', document_id: '42' })), {
    ok: true,
    message: { type: 'compaction_wakeup', document_id: '42' },
  })
  assert.equal(parseControlMessage(JSON.stringify({ v: 1, type: 'compaction_wakeup', document_id: '' })).ok, false)

  let calls = 0
  const time = virtualTime()
  const worker = createWorker({
    backend: {
      leaseCompaction: async () => {
        calls++
        return { ok: true, status: 200, entries: [], pending: null }
      },
      publishCheckpoint: async () => ({ ok: true, status: 200, checkpointVersion: 1, markerCleared: true }),
    },
    conf: testConf({ compactionIntervalMs: 60_000 }),
    clock: time.clock,
    sleep: time.sleep,
    log: quietLog,
  })
  t.after(() => worker.stop())

  worker.start()
  await eventually(() => calls === 1, 'initial pass ran')

  const control = createControlChannel({
    revocation: { control: async () => {} },
    wakeCompaction: () => worker.wake(),
    conf: { webhookSecret: 'wake-secret' },
    log: quietLog,
  })

  const body = JSON.stringify({ v: 1, type: 'compaction_wakeup', document_id: '42' })
  const ts = Math.floor(Date.now() / 1000)
  const res = control.receiveHttp({
    headers: {
      'x-vaulter-collab-timestamp': String(ts),
      'x-vaulter-collab-signature': signControl(body, 'wake-secret', ts),
    },
    rawBody: body,
  })

  assert.equal(res.status, 202)
  await eventually(() => calls >= 2, 'worker woke up before 60s interval')
})

test('VAULTER_COLLAB_EXTRA_EXTENSIONS validates at boot and roundtrips custom workbookReference nodes without loss', () => {
  const invalidJson = buildConfig({ VAULTER_COLLAB_EXTRA_EXTENSIONS: '{not-json' })
  assert.ok(validateConfig(invalidJson).some((line) => line.includes('VAULTER_COLLAB_EXTRA_EXTENSIONS')))
  assert.ok(validateCompactConfig({ ...invalidJson, webhookSecret: 'secret' }).some((line) => line.includes('VAULTER_COLLAB_EXTRA_EXTENSIONS')))

  const invalidType = buildConfig({
    VAULTER_COLLAB_EXTRA_EXTENSIONS: JSON.stringify([{ type: 'widget', name: 'bad' }]),
  })
  assert.ok(validateConfig(invalidType).some((line) => line.includes('type must be "node" or "mark"')))

  const specsJson = JSON.stringify([{
    type: 'node',
    name: 'workbookReference',
    documentTypes: ['vaulter/rich-text'],
    group: 'block',
    atom: true,
    attrs: {
      nodeId: { default: null },
      tableId: { default: null },
      rowIds: { default: [] },
      columnIds: { default: [] },
      revisionId: { default: null },
    },
  }])
  const validConf = buildConfig({
    NODE_ENV: 'development',
    VAULTER_COLLAB_EXTRA_EXTENSIONS: specsJson,
  })
  assert.deepEqual(validateConfig(validConf), [])

  const doc = {
    type: 'doc',
    content: [
      {
        type: 'workbookReference',
        attrs: {
          nodeId: 'wb-1',
          tableId: 'tbl_sales',
          rowIds: ['r1', 'r2'],
          columnIds: ['c_rev'],
          revisionId: 'rev-7',
        },
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Summary above.' }] },
    ],
  }

  const ydoc = TiptapTransformer.toYdoc(doc, FIELD, extensionsForWithExtras('vaulter/rich-text', validConf.extraExtensions))
  try {
    const projected = TiptapTransformer.fromYdoc(ydoc, FIELD)
    assert.deepEqual(lostAttributes(doc, projected), [])
    assert.equal(projected.content[0].type, 'workbookReference')
    assert.equal(projected.content[0].attrs.tableId, 'tbl_sales')
  } finally {
    ydoc.destroy()
  }
})
