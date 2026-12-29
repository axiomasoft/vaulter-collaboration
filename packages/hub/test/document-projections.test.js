import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { compactLease } from '../src/compaction.js'
import { test } from 'node:test'
import * as Y from 'yjs'
import { buildServer, createHooks } from '@vaulter/collaboration-hub'
import { projectHost, registryFor } from '../src/document-projections.js'
import { buildSeed, sha256Hex } from '../src/persistence.js'
import { createRoomSequencer } from '../src/room-sequencer.js'

const binding = { type: 'fixture/items', profile: 'strict', schema_version: 1, state_format: 'yjs-update-v2' }
const host = {
  documentType: binding.type, schemaVersion: 1, stateFormat: binding.state_format,
  seed(doc, { items }) {
    for (const [k, v] of Object.entries(items)) doc.getMap('items').set(k, v)
  },
  project(doc, ctx) {
    const items = Object.fromEntries(ctx.readMapRoot('items', ['items']))
    if (!Object.values(items).every(Number.isSafeInteger)) throw new TypeError('Expected integers')
    return { items }
  },
}

test('registration snapshots handlers, rejects duplicate triples and reserves the entire built-in namespace', async () => {
  const local = { ...host }
  const registry = registryFor([local, { ...host, schemaVersion: 2 }])
  local.project = () => ({})
  assert.equal(registry.resolve(binding).project, host.project)
  assert.ok(Object.isFrozen(registry.resolve(binding)))
  for (const invalid of [{ documentType: 'vaulter/rich-text' }, { documentType: 'vaulter/other' },
    { documentType: 'plain' }, { stateFormat: 'yjs-update-v1' }, { schemaVersion: 0 },
    { schemaVersion: '1' }, { seed: undefined }, { project: null }]) {
    assert.throws(() => createHooks({ documentProjections: [{ ...host, ...invalid }] }), TypeError)
  }
  await assert.rejects(buildServer({ documentProjections: [host, host] }), /Duplicate/)
  for (const incompatible of [{ type: 'other/items' }, { schema_version: 3 }, { profile: 'standard' }, { state_format: 'yjs-update-v1' }]) {
    assert.throws(() => registry.resolve({ ...binding, ...incompatible }), { code: 'unknown_type' })
  }
})

test('the reserved client seeds only lossless, synchronous JSON with a V1 update, including empty maps', () => {
  for (const items of [{}, { a: 1, b: 2 }]) {
    const log = { ...binding, content: { items } }
    assert.throws(() => buildSeed(log, 13), { code: 'unknown_type' })
    assert.throws(() => buildSeed(log, null, [host]), { code: 'projection_loss' })
    const seed = buildSeed(log, 13, [host])
    const doc = new Y.Doc()
    Y.applyUpdate(doc, seed)
    assert.deepEqual([...Y.decodeStateVector(Y.encodeStateVector(doc)).keys()], Object.keys(items).length ? [13] : [])
    assert.deepEqual(projectHost(host, doc), log.content)
    doc.destroy()
    for (const project of [() => ({ items: { extra: 1 } }), () => ({ items, bad: NaN }), () => Promise.resolve({ items })]) {
      assert.throws(() => buildSeed(log, 13, [{ ...host, project }]), { code: 'projection_loss' })
    }
  }
})

function update(change, client = 0x80000001) {
  const doc = new Y.Doc()
  doc.clientID = client
  change(doc)
  const bytes = Y.encodeStateAsUpdate(doc)
  doc.destroy()
  return { bytes, sha256: sha256Hex(bytes), boundClientId: client }
}

function journalRecord(seq, { bytes, sha256 }) {
  return { seq, payload: Buffer.from(bytes).toString('base64'), sha256 }
}

function sequence(t, append, maxBytes = Infinity) {
  const room = new Y.Doc()
  const seq = createRoomSequencer({
    generation: 1, room, projection: () => host, type: binding.type, append, maxBytes,
    load: async () => ({ ...binding, generation: 1, head_seq: 0, checkpoint_seq: 0, checkpoint: null, tail: [] }),
  })
  t.after(() => { seq.close(); room.destroy() })
  return { room, seq }
}

test('an invalid candidate never reaches append, including a sequence or a deleted item behind the same map name', async t => {
  let calls = 0
  const { room, seq } = sequence(t, () => { calls++ })
  for (const change of [
    doc => doc.getMap('foreign').set('a', 1),
    doc => doc.getMap('items').set('a', { hidden: true }),
    doc => doc.getArray('items').push([1]),
    doc => { const text = doc.getText('items'); text.insert(0, 'x'); text.delete(0, 1) },
  ]) {
    await assert.rejects(seq.submitUpdate(update(change)), { code: 'invalid_update' })
  }
  await assert.rejects(seq.serverUpdate(doc => doc.getMap('items').set('a', 'bad'), 3, () => { calls++ }), { code: 'invalid_update' })
  const limited = sequence(t, () => { calls++ }, 10)
  await assert.rejects(limited.seq.submitUpdate(update(doc => doc.getMap('items').set('a', 1))), { code: 'document_too_large' })
  assert.equal(calls, 0)
  assert.equal(seq.appliedSeq, 0)
  assert.deepEqual([...room.share.keys()], [])
})

test('one rebase validates the new prefix and the retry, then overlapping clocks require the exact receipt', async t => {
  const other = update(doc => doc.getMap('items').set('a', 1), 2)
  const edit = update(doc => doc.getMap('items').set('b', 2))
  const attempts = []
  const { room, seq } = sequence(t, async ({ baseSeq, receiptOnly }) => {
    attempts.push([baseSeq, receiptOnly])
    if (baseSeq === 0) throw Object.assign(new Error(), { code: 'base_moved', replay: {
      generation: 1, checkpoint_seq: 0, head_seq: 1, state_format: binding.state_format,
      checkpoint: null, tail: [journalRecord(1, other)],
    } })
    return { seq: 2, sha256: edit.sha256 }
  })
  await seq.submitUpdate(edit)
  await seq.submitUpdate(edit)
  assert.deepEqual(attempts, [[0, false], [1, false], [2, true]])
  assert.deepEqual(projectHost(host, room), { items: { a: 1, b: 2 } })
})

test('checkpoint-incompatible roots are refused before seed, append, replay and compact', async t => {
  const direct = {
    ...host,
    seed(doc, snapshot) {
      for (const [k, v] of Object.entries(snapshot)) doc.getMap('direct').set(k, v)
    },
    project(doc, ctx) { return Object.fromEntries(ctx.readMapRoot('direct', ['direct'])) },
  }
  for (const key of [null, '0', '-1', '123']) {
    const doc = new Y.Doc()
    const room = new Y.Doc()
    const seed = buildSeed({ ...binding, content: { a: 1 } }, 12, [direct])
    Y.applyUpdate(doc, seed)
    doc.clientID = 0x80000001
    const base = { ...binding, generation: 1, checkpoint: null, checkpoint_seq: 0, head_seq: 1,
      tail: [journalRecord(1, { bytes: seed, sha256: sha256Hex(seed) })] }
    let calls = 0
    const seq = createRoomSequencer({
      generation: 1, room, projection: () => direct, type: binding.type, load: async () => base,
      append: async () => { calls++; return { seq: 2 } },
    })
    t.after(() => { seq.close(); room.destroy(); doc.destroy() })
    await seq.catchUp()
    const vector = Y.encodeStateVector(doc)
    if (key === null) doc.getMap('direct').delete('a')
    else doc.getMap('direct').set(key, 2)
    const bytes = Y.encodeStateAsUpdate(doc, vector)
    const edit = { bytes, sha256: sha256Hex(bytes), boundClientId: doc.clientID }
    await assert.rejects(seq.submitUpdate(edit), { code: 'invalid_update' })
    assert.equal(calls, 0)
    const content = Object.fromEntries(doc.getMap('direct'))
    assert.throws(() => buildSeed({ ...binding, content }, 12, [direct]), { code: 'projection_loss' })
    base.head_seq = 2
    base.tail.push(journalRecord(2, edit))
    await assert.rejects(seq.catchUp(), { code: 'invalid_update' })
    assert.equal(seq.appliedSeq, 1)
    assert.deepEqual(projectHost(direct, room), { a: 1 })
    assert.throws(() => compactLease({
      ...base, document: '42', protocol: 'yjs', lease_token: 'fixture', checkpoint_version: 1,
    }, [direct]), { reason: 'projection_loss' })
  }
})

test('rejected seed and project promises are contained without logging private errors or ending the process', () => {
  const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import * as Y from 'yjs'
    import { registryFor, projectHost, seedHost } from '${new URL('../src/document-projections.js', import.meta.url)}'
    const doc = new Y.Doc()
    const projection = {
      documentType: 'test/map', schemaVersion: 1, stateFormat: 'yjs-update-v2',
      seed() {}, project() { return { items: {} } },
    }
    for (const name of ['seed', 'project']) {
      const explicit = { ...projection, [name]: async () => { throw new Error('test-validation') } }
      assert.throws(() => registryFor([explicit]), TypeError)
      for (const callback of [
        () => Promise.reject(new Error('test-validation')),
        () => Promise.resolve({ items: {} }),
        () => { throw new Error('test-validation') },
      ]) {
        const candidate = { ...projection, [name]: callback }
        registryFor([candidate])
        assert.throws(() => seedHost(candidate, { items: {} }, 12), { code: 'projection_loss' })
        if (name === 'project') assert.throws(() => projectHost(candidate, doc), { code: 'invalid_update' })
      }
    }
    assert.throws(() => projectHost({ ...projection, project: () => null }, doc), { code: 'invalid_update' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(projectHost(projection, doc), { items: {} })
    doc.destroy()
    console.log('healthy')
  `], { encoding: 'utf8' })
  assert.equal(child.status, 0)
  assert.equal(child.stderr, '')
  assert.equal(child.stdout.trim(), 'healthy')
})

test('first-party Office codecs (vaulter/slides, vaulter/board, vaulter/html) seed, validate, and compact end-to-end while vaulter/unknown stays rejected', async (t) => {
  const { createJsonMapProjection, registerDocumentProjection, registeredDocumentProjections } = await import('@vaulter/collaboration-hub')
  const registry = registryFor()

  assert.ok(registeredDocumentProjections().some((entry) => entry.documentType === 'vaulter/slides'))
  assert.ok(registeredDocumentProjections().some((entry) => entry.documentType === 'vaulter/board'))
  assert.ok(registeredDocumentProjections().some((entry) => entry.documentType === 'vaulter/html'))

  const fixtures = [
    ['vaulter/slides', 'slides', { deckTitle: 'Q4 Review', slides: [{ id: 's1', title: 'Intro' }] }],
    ['vaulter/board', 'board', { viewport: { x: 0, y: 0, zoom: 1 }, nodes: [{ id: 'n1', label: 'Start' }] }],
    ['vaulter/html', 'html', { source: '<section><h1>Title</h1></section>', mode: 'html' }],
  ]

  for (const [type, rootName, snapshot] of fixtures) {
    const officeBinding = { type, profile: 'strict', schema_version: 1, state_format: 'yjs-update-v2' }
    const projection = registry.resolve(officeBinding)
    assert.equal(projection.documentType, type)
    assert.throws(() => registry.resolve({ ...officeBinding, profile: 'standard' }), { code: 'unknown_type' })
    assert.throws(() => registry.resolve({ ...officeBinding, state_format: 'yjs-update-v1' }), { code: 'unknown_type' })
    assert.throws(() => registry.resolve({ ...officeBinding, schema_version: 2 }), { code: 'unknown_type' })

    const seed = buildSeed({ ...officeBinding, content: snapshot }, 11)
    const doc = new Y.Doc()
    Y.applyUpdate(doc, seed)
    assert.deepEqual(projectHost(projection, doc), snapshot)

    const room = new Y.Doc()
    const base = {
      ...officeBinding, generation: 1, checkpoint: null, checkpoint_seq: 0, head_seq: 1,
      tail: [journalRecord(1, { bytes: seed, sha256: sha256Hex(seed) })],
    }
    const seq = createRoomSequencer({
      generation: 1, room, projection: () => projection, type, load: async () => base,
      append: async () => ({ seq: 2 }),
    })
    t.after(() => { seq.close(); room.destroy(); doc.destroy() })
    await seq.catchUp()

    // Foreign root and prototype-pollution keys are refused before append.
    await assert.rejects(seq.submitUpdate(update((d) => d.getMap('foreign').set('x', 1))), { code: 'invalid_update' })
    await assert.rejects(seq.submitUpdate(update((d) => d.getMap(rootName).set('__proto__', { polluted: true }))), { code: 'invalid_update' })
    await assert.rejects(seq.submitUpdate(update((d) => d.getArray(rootName).push([1]))), { code: 'invalid_update' })

    // Compaction produces a faithful JSON projection and V2 checkpoint.
    const compacted = compactLease({
      ...base, document: '42', protocol: 'yjs', lease_token: 'office-lease', checkpoint_version: 1,
    })
    assert.deepEqual(compacted.content, snapshot)
    assert.equal(compacted.stateFormat, 'yjs-update-v2')
  }

  // Unregistered vaulter/* types remain rejected.
  for (const unknown of ['vaulter/unknown', 'vaulter/other', 'vaulter/spreadsheet']) {
    assert.throws(
      () => registry.resolve({ type: unknown, profile: 'strict', schema_version: 1, state_format: 'yjs-update-v2' }),
      { code: 'unknown_type' },
    )
  }

  // Built-in TipTap schemas cannot be shadowed via registerDocumentProjection.
  const dummyCodec = createJsonMapProjection({ documentType: 'vaulter/html-source', rootName: 'source' })
  assert.throws(() => registerDocumentProjection('vaulter/rich-text', dummyCodec), TypeError)
  assert.throws(() => registerDocumentProjection('vaulter/markdown', dummyCodec), TypeError)
  assert.throws(() => registerDocumentProjection('vaulter/slides', dummyCodec), /Duplicate/)

  // Dynamic pluggable registration works end-to-end and cleanly disposes.
  const dispose = registerDocumentProjection('vaulter/html-source', {
    schemaVersion: 1,
    stateFormat: 'yjs-update-v2',
    seed: dummyCodec.seed,
    project: dummyCodec.project,
  })
  t.after(() => dispose())

  const dynamicRegistry = registryFor()
  const dynamicBinding = { type: 'vaulter/html-source', profile: 'strict', schema_version: 1, state_format: 'yjs-update-v2' }
  const dynamicSeed = buildSeed({ ...dynamicBinding, content: { body: '<p>Hello</p>' } }, 17)
  const dynamicCompacted = compactLease({
    ...dynamicBinding,
    document: '99',
    generation: 0,
    protocol: 'yjs',
    lease_token: 'dyn',
    checkpoint_version: 1,
    checkpoint: null,
    checkpoint_seq: 0,
    head_seq: 1,
    tail: [journalRecord(1, { bytes: dynamicSeed, sha256: sha256Hex(dynamicSeed) })],
  })
  assert.deepEqual(dynamicCompacted.content, { body: '<p>Hello</p>' })
  assert.equal(dynamicRegistry.hasType('vaulter/html-source'), true)

  assert.equal(dispose(), true)
  assert.equal(dispose(), false)
  assert.throws(() => registryFor().resolve(dynamicBinding), { code: 'unknown_type' })
})

