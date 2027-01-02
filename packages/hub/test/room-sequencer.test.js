import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Document, Hocuspocus } from '@hocuspocus/server'
import { TiptapTransformer } from '@hocuspocus/transformer'
import * as Y from 'yjs'
import { compactLease } from '../src/compaction.js'
import { createRoomSequencer, prepareOnCopy, verifyCurrentRange } from '../src/room-sequencer.js'
import { createPersistence, sha256Hex } from '../src/persistence.js'
import { createStrictRooms } from '../src/strict-rooms.js'
import { extensionsFor } from '../src/schema.js'

const browserId = 0x80000007
const field = 'default'
const deferred = () => Promise.withResolvers()

function fixture() {
  const doc = new Y.Doc()
  doc.clientID = 1
  const p = new Y.XmlElement('paragraph')
  const text = new Y.XmlText()
  p.insert(0, [text])
  p.setAttribute('blockId', 'terms')
  doc.getXmlFragment(field).insert(0, [p])
  text.insert(0, 'Pay in 15 days', { link: { href: 'https://example.com/' }, bold: {} })
  return doc
}

function textOf(doc) {
  return doc.getXmlFragment(field).get(0).get(0)
}

test('strict review updates bind new marks and structural records to the authenticated subject', async (t) => {
  const base = fixture()
  const room = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const log = { generation: 3, checkpoint, checkpoint_seq: 1, head_seq: 1, tail: [] }
  const sequence = createRoomSequencer({
    room, generation: 3, load: async () => log,
    append: async (update) => {
      log.tail.push({ seq: ++log.head_seq, payload: update.payload, sha256: update.sha256 })
      return { seq: log.head_seq }
    },
  })
  t.after(() => { sequence.close(); room.destroy(); base.destroy() })
  await sequence.catchUp()
  const submit = async (subject, change) => {
    const client = new Y.Doc()
    Y.applyUpdate(client, Y.encodeStateAsUpdate(room))
    client.clientID = browserId
    const vector = Y.encodeStateVector(client)
    change(client)
    const bytes = Y.encodeStateAsUpdate(client, vector)
    client.destroy()
    return sequence.submitUpdate({ bytes, boundClientId: browserId, subject,
      payload: Buffer.from(bytes).toString('base64'), sha256: sha256Hex(bytes) })
  }
  const recordName = 'vaulter:reviewStructure:default'
  const mark = { suggestionId: 'proposal', groupId: 'group', author: 'alice', kind: 'insert' }
  const entry = { order: 1, record: {
    suggestionId: 'structure', groupId: 'group', author: 'alice', blockId: 'terms', kind: 'attr_change',
    from: 0, to: 0, parentId: null, conflicted: false, conflictReason: null, conflictWithId: null,
    payload: { attr: 'textAlign', oldValue: null, newValue: 'center' },
  } }
  const marked = (doc, attrs = mark) => textOf(doc).format(0, 3, { reviewSuggestion: attrs })
  const recorded = (doc, key = 'structure', value = entry) => doc.getMap(recordName).set(key, value)
  for (const [subject, change] of [
    ['bob', marked], ['bob', recorded], [null, marked],
    ['alice', (doc) => marked(doc, { ...mark, kind: 'invalid' })],
    ['alice', (doc) => recorded(doc, 'wrong-key')],
    ['alice', (doc) => recorded(doc, 'structure', { ...entry, order: '1' })],
  ]) {
    await assert.rejects(submit(subject, change), { code: 'invalid_update' })
    assert.equal(log.head_seq, 1)
  }

  await submit('alice', (doc) => { marked(doc); recorded(doc) })
  await submit('bob', (doc) => textOf(doc).insert(0, '!', {}))
  await assert.rejects(submit('bob', (doc) => marked(doc, { ...mark, author: 'bob' })), { code: 'invalid_update' })
  await assert.rejects(submit('bob', (doc) => recorded(doc, 'structure', {
    ...entry, record: { ...entry.record, author: 'bob' },
  })), { code: 'invalid_update' })
  assert.equal(log.head_seq, 3)
  assert.deepEqual(room.getMap(recordName).get('structure'), entry)
})

test('structural review replacement carries overlapping marks and leaves the shared records intact', (t) => {
  const expected = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Review', marks: [
    { type: 'reviewSuggestion', attrs: { suggestionId: 'one', kind: 'insert', author: 'alice', groupId: 'group' } },
    { type: 'reviewSuggestion', attrs: { suggestionId: 'two', kind: 'delete', author: 'bob', groupId: 'another' } },
  ] }] }] }
  const replacement = structuredClone(expected)
  replacement.content[0].content[0].text = 'Updated'
  const base = TiptapTransformer.toYdoc(expected, field, extensionsFor('vaulter/rich-text', expected))
  t.after(() => base.destroy())
  const records = base.getMap('vaulter:reviewStructure:default')
  const record = { order: 1, record: { suggestionId: 'structural', author: 'alice' } }
  records.set('structural', record)
  const { bytes } = prepareOnCopy(base, { operation: 'review.suggestion.accept', decision: 'accepted',
    atomic_effects: [{ effect: 'replace_review_document', expected, replacement }],
  }, 2, 'review')

  Y.applyUpdate(base, bytes)
  const projected = TiptapTransformer.fromYdoc(base, field)
  assert.equal(projected.content[0].content[0].text, 'Updated')
  assert.deepEqual(projected.content[0].content[0].marks.map(mark => mark.attrs.suggestionId), ['one', 'two'])
  assert.deepEqual(records.get('structural'), record)
})

test('journal import replaces the document only at its registered generation and position', async (t) => {
  const type = 'vaulter/rich-text'
  const base = fixture()
  base.getMap('vaulter:reviewStructure:default').set('old', { order: 1, record: { suggestionId: 'old' } })
  const room = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const log = { generation: 3, checkpoint, checkpoint_seq: 5, head_seq: 5, tail: [] }
  const sequence = createRoomSequencer({ room, generation: 3, load: async () => log })
  t.after(() => { sequence.close(); room.destroy(); base.destroy() })
  const replacement = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'imported' },
    content: [{ type: 'text', text: 'Imported DOCX' }] }] }
  const run = (intent, settle) => sequence.runCommand({ id: 'row', command_id: 'import', fingerprint: 'fingerprint',
    intent: { operation: 'exchange.apply_import', base_generation: 3, base_position: 5,
      atomic_effects: [{ effect: 'exchange.apply_import', replacement }], ...intent },
  }, 2, type, settle)
  const reject = async (request) => {
    assert.equal(request.kind, 'reject')
    assert.equal(request.reason, 'precondition_failed')
    assert.deepEqual(request.updates, [])
    return { state: 'rejected' }
  }
  await run({ base_generation: 2 }, reject)
  await run({ base_position: 4 }, reject)
  for (const bad of [{ type: 'paragraph' }, { type: 'doc', content: [{ type: 'text', text: 'wrong child' }] },
    { type: 'doc', content: [{ type: 'paragraph', attrs: { undeclared: null } }] }]) {
    await run({ atomic_effects: [{ effect: 'exchange.apply_import', replacement: bad }] }, reject)
  }
  const receipt = await run({}, async (request) => {
    assert.equal(request.base_seq, 5)
    assert.equal(request.kind, 'commit')
    assert.match(textOf(room).toString(), /Pay in 15 days/)
    assert.equal(request.updates.length, 1)
    log.tail.push({ seq: ++log.head_seq, ...request.updates[0] })
    return { state: 'committed', receipt_id: 'receipt', to_seq: 6 }
  })
  assert.equal(receipt.receipt_id, 'receipt')
  assert.deepEqual(TiptapTransformer.fromYdoc(room, field), replacement)
  assert.equal(room.getMap('vaulter:reviewStructure:default').size, 0)
  await run({}, reject)
  assert.equal(log.head_seq, 6)

  const competing = structuredClone(replacement)
  competing.content[0].content[0].text = 'Another import'
  let attempts = 0
  await run({ base_position: 6, atomic_effects: [{ effect: 'exchange.apply_import', replacement: competing }] }, (request) => {
    if (++attempts === 2) {
      assert.equal(request.base_seq, 7)
      return reject(request)
    }
    assert.equal(request.kind, 'commit')
    assert.equal(request.updates.length, 1)
    const interleaving = new Y.Doc()
    Y.applyUpdate(interleaving, Y.encodeStateAsUpdate(room))
    const vector = Y.encodeStateVector(interleaving)
    textOf(interleaving).insert(0, 'Concurrent edit. ')
    const bytes = Buffer.from(Y.encodeStateAsUpdate(interleaving, vector))
    interleaving.destroy()
    log.tail.push({ seq: ++log.head_seq, payload: bytes.toString('base64'), sha256: sha256Hex(bytes) })
    throw Object.assign(new Error('base_moved'), { code: 'base_moved' })
  })
  assert.equal(attempts, 2)
  assert.match(textOf(room).toString(), /^Concurrent edit/)
})

test('keeps a browser update private until append and replays the committed bytes', async () => {
  const base = fixture()
  const room = new Y.Doc()
  const client = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const log = { generation: 3, checkpoint, checkpoint_seq: 40, head_seq: 40, tail: [] }
  const blocked = deferred()
  const entered = deferred()
  const sequencer = createRoomSequencer({
    room,
    generation: 3,
    load: async () => log,
    append: async (update) => {
      entered.resolve()
      await blocked.promise
      log.tail.push({ seq: ++log.head_seq, payload: update.payload, sha256: update.sha256 })
      return { seq: log.head_seq }
    },
  })
  await sequencer.catchUp()
  Y.applyUpdate(client, Y.encodeStateAsUpdate(base))
  client.clientID = browserId
  const position = Y.encodeStateVector(client)
  textOf(client).insert(0, 'Please ')
  const bytes = Y.encodeStateAsUpdate(client, position)
  const writing = sequencer.submitUpdate({
    bytes, boundClientId: browserId, sha256: sha256Hex(bytes), payload: Buffer.from(bytes).toString('base64'),
  })
  await entered.promise
  assert.match(textOf(client).toString(), /Please/)
  assert.doesNotMatch(textOf(room).toString(), /Please/)
  assert.equal(sequencer.appliedSeq, 40)
  blocked.resolve()
  await writing
  assert.match(textOf(room).toString(), /Please/)
  assert.equal(sequencer.appliedSeq, 41)

  // A lower-namespace insertion is neither applied nor submitted to SQL.
  const vector = Y.encodeStateVector(client)
  client.clientID = 100
  textOf(client).insert(0, 'forged')
  await assert.rejects(sequencer.submitUpdate({ bytes: Y.encodeStateAsUpdate(client, vector), boundClientId: browserId }), { code: 'client_id_conflict' })
  assert.equal(log.head_seq, 41)
  for (const doc of [base, room, client]) doc.destroy()
})

test('a partial command failure leaves the base untouched and a valid replacement retains mark attributes', () => {
  const base = fixture()
  const replacement = { effect: 'replace_exact', block_id: 'terms', expected: '15', replacement: '30' }
  const intent = { atomic_effects: [replacement, { ...replacement, expected: 'absent' }] }
  assert.throws(() => prepareOnCopy(base, intent, 2, 'cmd-1'), { code: 'precondition_failed' })
  assert.match(textOf(base).toString(), /15/)

  const { bytes } = prepareOnCopy(base, { atomic_effects: [replacement] }, 2, 'cmd-1')
  Y.applyUpdate(base, bytes)
  assert.deepEqual(textOf(base).toDelta(), [{ insert: 'Pay in 30 days', attributes: { link: { href: 'https://example.com/' }, bold: {} } }])
  base.destroy()
})

test('Office ancestor v1 checks the current path and selected attributes before replacing text', (t) => {
  const base = fixture()
  t.after(() => base.destroy())
  const root = base.getXmlFragment(field)
  const guard = {
    block_id: 'terms', ancestor_version: 1, ancestor_attributes: [[]],
    expected_ancestor_hash: sha256Hex('[["doc",[]]]'),
  }
  const intent = {
    preconditions: [{ block_id: 'terms', expected_block: TiptapTransformer.fromYdoc(base, field).content[0] }, guard],
    atomic_effects: [{ effect: 'replace_exact', block_id: 'terms', expected: '15', replacement: '30' }],
  }
  const prepare = () => prepareOnCopy(base, intent, 2, 'cmd-1')
  assert.ok(prepare().bytes)

  const quote = new Y.XmlElement('blockquote')
  quote.insert(0, [root.get(0).clone()])
  root.delete(0, 1)
  root.insert(0, [quote])
  assert.throws(prepare, { code: 'precondition_failed' })

  quote.setAttribute('access', 'team/α')
  guard.ancestor_attributes = [[], ['access', 'locked']]
  guard.expected_ancestor_hash = sha256Hex('[["doc",[]],["blockquote",[["access","team/α"]]]]')
  quote.setAttribute('color', 'red')
  assert.ok(prepare().bytes)
  quote.setAttribute('locked', true)
  assert.throws(prepare, { code: 'precondition_failed' })
  quote.removeAttribute('locked')
  quote.setAttribute('access', 'private')
  assert.throws(prepare, { code: 'precondition_failed' })
  quote.setAttribute('access', 'team/α')
  guard.ancestor_version = 2
  assert.throws(prepare, { code: 'precondition_failed' })
  assert.match(quote.get(0).get(0).toString(), /15/)
})

test('strict review commits all six structural profiles and settles review rejection without an update', async (t) => {
  const type = 'vaulter/rich-text'
  const paragraph = (blockId, text, marks) => ({
    type: 'paragraph', attrs: { blockId }, content: [{ type: 'text', text, ...(marks && { marks }) }],
  })
  const heading = level => ({ ...paragraph('title', 'Title'), type: 'heading', attrs: { blockId: 'title', level } })
  const cell = (blockId, text) => ({ type: 'tableCell', content: [paragraph(blockId, text)] })
  const document = { type: 'doc', content: [heading(1), paragraph('left', 'Alpha Beta'), paragraph('right', 'Gamma')] }
  const base = TiptapTransformer.toYdoc(document, field, extensionsFor(type))
  const room = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const log = { generation: 3, type, checkpoint, checkpoint_seq: 1, head_seq: 1, tail: [] }
  const sequencer = createRoomSequencer({ room, generation: 3, load: async () => log, append: async () => assert.fail() })
  t.after(() => {
    sequencer.close()
    room.destroy()
    base.destroy()
  })

  const settle = async request => {
    for (const { payload, sha256 } of request.updates) log.tail.push({ seq: ++log.head_seq, payload, sha256 })
    return request.kind === 'commit' ? { state: 'committed', to_seq: log.head_seq } : { state: 'rejected' }
  }
  const run = (intent, expectedKind, updates) => sequencer.runCommand(
    { id: 'row', command_id: 'review-key', fingerprint: 'fingerprint', intent }, 2, type,
    request => {
      assert.equal(request.kind, expectedKind)
      assert.equal(request.updates.length, updates)
      return settle(request)
    },
  )
  const accept = (expected, replacement) => ({
    operation: 'review.suggestion.accept', decision: 'accepted',
    atomic_effects: [{ effect: 'replace_review_document', expected, replacement }],
  })
  const reject = { operation: 'review.suggestion.reject', decision: 'rejected', atomic_effects: [] }
  const edits = [
    ['mark_change', children => { children[1] = paragraph('left', 'Alpha Beta', [{ type: 'bold' }]) }],
    ['attr_change', children => { children[0] = heading(2) }],
    ['block_split', children => { children.splice(1, 1, paragraph('left', 'Alpha'), paragraph('split', ' Beta')) }],
    ['block_join', children => { children.splice(2, 2, paragraph('split', ' BetaGamma')) }],
    ['list_change', children => {
      children[1] = { type: 'bulletList', content: [{ type: 'listItem', content: [children[1]] }] }
    }],
    ['table_change', children => {
      children.push({ type: 'table', content: [{ type: 'tableRow', content: [cell('a1', 'A'), cell('b1', 'B')] }] })
    }],
  ]
  let current = document
  for (const [kind, edit] of edits) {
    const replacement = structuredClone(current)
    edit(replacement.content)
    assert.equal((await run({ ...reject, suggestions: [{ kind }] }, 'commit', 0)).state, 'committed')
    assert.equal((await run({ ...accept(current, replacement), suggestions: [{ kind }] }, 'commit', 1)).state, 'committed')
    const expectedRoom = TiptapTransformer.toYdoc(replacement, field, extensionsFor(type))
    assert.deepEqual(
      JSON.parse(JSON.stringify(TiptapTransformer.fromYdoc(room, field))),
      JSON.parse(JSON.stringify(TiptapTransformer.fromYdoc(expectedRoom, field))),
    )
    expectedRoom.destroy()
    current = replacement
  }

  const before = Y.encodeStateAsUpdate(room)
  assert.equal((await run(accept(document, current), 'reject', 0)).state, 'rejected')
  assert.deepEqual(Y.encodeStateAsUpdate(room), before)
  assert.equal(log.head_seq, 7)
  assert.throws(() => prepareOnCopy(room, { atomic_effects: [] }, 2, 'unsupported'), { code: 'invalid_intent' })
})

test('the strict worker rejects an oversized command and can commit the next command', async (t) => {
  const base = fixture()
  const room = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const log = { generation: 3, type: 'vaulter/rich-text', checkpoint, checkpoint_seq: 40, head_seq: 40, tail: [] }
  const documentId = 'document'
  const command = (id, commandId, replacement) => ({
    id, command_id: commandId, fingerprint: `fingerprint-${id}`,
    intent: { atomic_effects: [{ effect: 'replace_exact', block_id: 'terms', expected: '15', replacement }] },
  })
  const oversized = command('oversized', 'cmd-1', 'x'.repeat(1000))
  const valid = command('valid', 'cmd-2', '30')
  const pending = [oversized, valid]
  const settleCommand = t.mock.fn(async ({ id, kind, reason, updates }) => {
    assert.equal(id, pending[0].id)
    if (kind === 'reject') {
      assert.equal(reason, 'precondition_failed')
      assert.deepEqual(updates, [])
      pending.shift()
      return { state: 'rejected', rejection_code: reason }
    }
    for (const { payload, sha256 } of updates) log.tail.push({ seq: ++log.head_seq, payload, sha256 })
    pending.shift()
    return { state: 'committed', to_seq: log.head_seq }
  })
  const worker = createStrictRooms({
    enabled: true,
    conf: { maxDocumentBytes: Y.encodeStateAsUpdateV2(base).length + 128 },
    log: {},
    backend: {
      acquireOwnership: async () => ({ owner_fence: 1, log, server_client_id: 2 }),
      renewOwnership: async () => {},
      nextCommand: async ({ document_id: document }) => document
        ? { command: pending[0] ?? null }
        : { targets: pending.length ? [{ document: documentId, generation: 3 }] : [] },
      settleCommand,
    },
  })
  t.after(async () => {
    await worker.stop()
    room.destroy()
    base.destroy()
  })
  const entry = await worker.open({ document_id: documentId, generation: 3 }, room, {})
  worker.start()

  await worker.wake()
  assert.equal(settleCommand.mock.callCount(), 1)
  assert.partialDeepStrictEqual(settleCommand.mock.calls[0].arguments[0], {
    id: oversized.id, kind: 'reject', reason: 'precondition_failed', base_seq: 40, updates: [],
  })
  assert.deepEqual(pending, [valid])
  assert.equal(log.head_seq, 40)
  assert.equal(entry.seq.appliedSeq, 40)
  assert.deepEqual(textOf(room).toDelta(), textOf(base).toDelta())

  await worker.wake()
  assert.equal(settleCommand.mock.callCount(), 2)
  assert.partialDeepStrictEqual(settleCommand.mock.calls[1].arguments[0], { id: valid.id, kind: 'commit', base_seq: 40 })
  assert.deepEqual(pending, [])
  assert.equal(entry.seq.appliedSeq, 41)
  assert.equal(textOf(room).toDelta()[0].insert, 'Pay in 30 days')
})

test('replaces a unique text run on either side of a hard break and verifies its evidence', async (t) => {
  const base = fixture()
  t.after(() => base.destroy())
  const paragraph = base.getXmlFragment(field).get(0)
  const hardBreak = new Y.XmlElement('hardBreak')
  const second = new Y.XmlText('Then pay 🚀 25.')
  paragraph.insert(1, [hardBreak, second])
  const expectedBlock = {
    type: 'paragraph', attrs: { blockId: 'terms' }, content: [
      { type: 'text', text: 'Pay in 15 days', marks: [
        { type: 'link', attrs: { href: 'https://example.com/' } },
        { type: 'bold' },
      ] },
      { type: 'hardBreak' },
      { type: 'text', text: 'Then pay 🚀 25.' },
    ],
  }
  const effect = { effect: 'replace_exact', block_id: 'terms', expected: '15', replacement: '30' }
  const prepared = prepareOnCopy(base, {
    preconditions: [{ block_id: 'terms', expected_block: expectedBlock }],
    atomic_effects: [effect, { ...effect, expected: '25', replacement: '50' }],
  }, 2, 'cmd-1')
  Y.applyUpdate(base, prepared.bytes)

  assert.deepEqual(paragraph.toArray(), [textOf(base), hardBreak, second])
  assert.deepEqual(textOf(base).toDelta(), [
    { insert: 'Pay in 30 days', attributes: { link: { href: 'https://example.com/' }, bold: {} } },
  ])
  assert.deepEqual(second.toDelta(), [{ insert: 'Then pay 🚀 50.' }])
  const [firstRange, secondRange] = prepared.evidence.ranges
  assert.equal(firstRange.start_utf16, 7)
  assert.equal(secondRange.start_utf16, 'Pay in 30 days\uFFFCThen pay 🚀 '.length)
  const log = {
    generation: 3, head_seq: 42, checkpoint_seq: 42,
    checkpoint: Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64'), tail: [],
  }
  assert.deepEqual(await verifyCurrentRange(log, firstRange), {
    text: '30', textPassed: true, marks: ['bold', 'link'], marksPassed: true,
  })
  assert.deepEqual(await verifyCurrentRange(log, secondRange), {
    text: '50', textPassed: true, marks: [], marksPassed: true,
  })

  for (const expected of ['daysThen', 'days\uFFFCThen']) {
    assert.throws(() => prepareOnCopy(base, { atomic_effects: [{ ...effect, expected }] }, 3, 'cmd-2'), {
      code: 'precondition_failed',
    })
  }
  second.insert(second.length, ' 30')
  assert.throws(() => prepareOnCopy(base, { atomic_effects: [{ ...effect, expected: '30' }] }, 3, 'cmd-2'), {
    code: 'precondition_failed',
  })
})

test('a missing dependency cannot advance the room, and delete-only bytes do advance the position', async () => {
  const base = fixture()
  const client = new Y.Doc()
  const room = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const log = { generation: 3, checkpoint, checkpoint_seq: 40, head_seq: 40, tail: [] }
  const sequence = createRoomSequencer({
    room, generation: 3, load: async () => log,
    append: async ({ payload, sha256 }) => {
      log.tail.push({ seq: ++log.head_seq, payload, sha256 })
      return { seq: log.head_seq }
    },
  })
  await sequence.catchUp()
  Y.applyUpdate(client, Y.encodeStateAsUpdate(base))
  client.clientID = browserId
  const submit = (bytes) => sequence.submitUpdate({
    bytes, boundClientId: browserId, payload: Buffer.from(bytes).toString('base64'), sha256: sha256Hex(bytes),
  })
  const initialVector = Y.encodeStateVector(client)
  textOf(client).insert(0, 'A')
  const first = Y.encodeStateAsUpdate(client, initialVector)
  const nextVector = Y.encodeStateVector(client)
  textOf(client).insert(1, 'B')
  const second = Y.encodeStateAsUpdate(client, nextVector)
  await assert.rejects(submit(second), { code: 'missing_dependencies' })
  assert.equal(sequence.appliedSeq, 40)
  await submit(first)
  await submit(second)

  const beforeDelete = Y.encodeStateVector(client)
  textOf(client).delete(0, 2)
  const deletion = Y.encodeStateAsUpdate(client, beforeDelete)
  assert.deepEqual(Y.encodeStateVector(client), beforeDelete)
  await submit(deletion)
  assert.equal(sequence.appliedSeq, 43)
  assert.equal(textOf(room).toDelta()[0].insert, 'Pay in 15 days')
  for (const doc of [room, base, client]) doc.destroy()
})

test('a strict append uses one call, or two when the append response contains a newer prefix', async () => {
  const base = fixture()
  const client = new Y.Doc()
  const other = new Y.Doc()
  const room = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const log = { generation: 3, checkpoint, checkpoint_seq: 40, head_seq: 40, tail: [] }
  let calls = 0
  let appendBase = 40
  const sequence = createRoomSequencer({
    room, generation: 3, load: async () => { calls++; return log },
    append: async ({ baseSeq, sha256 }) => {
      calls++
      if (baseSeq !== appendBase) {
        throw Object.assign(new Error('base_moved'), { code: 'base_moved', replay: log })
      }
      return { seq: ++appendBase, sha256 }
    },
  })
  await sequence.catchUp()
  const record = (bytes) => ({ seq: log.head_seq + 1, payload: Buffer.from(bytes).toString('base64'), sha256: sha256Hex(bytes) })
  const submit = (bytes) => sequence.submitUpdate({
    bytes, boundClientId: browserId, payload: Buffer.from(bytes).toString('base64'), sha256: sha256Hex(bytes),
  })
  for (const doc of [client, other]) Y.applyUpdate(doc, Y.encodeStateAsUpdate(base))
  client.clientID = browserId
  other.clientID = 0x80000009

  // The proven record itself: applied, and the room moves on.
  const before = Y.encodeStateVector(client)
  textOf(client).insert(0, 'A')
  calls = 0
  await submit(Y.encodeStateAsUpdate(client, before))
  assert.equal(calls, 1)
  assert.equal(sequence.appliedSeq, 41)
  assert.equal(textOf(room).toString(), textOf(client).toString())

  const remoteVector = Y.encodeStateVector(other)
  textOf(other).insert(0, 'X')
  const remote = Y.encodeStateAsUpdate(other, remoteVector)
  const next = Y.encodeStateVector(client)
  textOf(client).insert(0, 'B')
  log.head_seq = ++appendBase
  log.tail = [{ ...record(remote), seq: appendBase }]
  calls = 0
  await submit(Y.encodeStateAsUpdate(client, next))
  assert.equal(calls, 2)
  assert.equal(sequence.appliedSeq, 43)
  assert.match(textOf(room).toString(), /X/)

  textOf(other).insert(1, 'Y')
  const skipped = Y.encodeStateVector(other)
  textOf(other).insert(2, 'Z')
  log.head_seq = ++appendBase
  log.tail = [{ ...record(Y.encodeStateAsUpdate(other, skipped)), seq: appendBase }]
  const lastVector = Y.encodeStateVector(client)
  textOf(client).insert(0, 'C')
  await assert.rejects(submit(Y.encodeStateAsUpdate(client, lastVector)), { code: 'missing_dependencies' })
  assert.equal(sequence.appliedSeq, 43)
  assert.doesNotMatch(textOf(room).toString(), /Z/)
  for (const doc of [room, base, client, other]) doc.destroy()
})

test('a claimed hash for different bytes cannot authorize a strict append', async () => {
  const base = fixture()
  const client = new Y.Doc()
  const other = new Y.Doc()
  const room = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const log = { generation: 3, checkpoint, checkpoint_seq: 40, head_seq: 40, tail: [] }
  let substitute = null
  const sequence = createRoomSequencer({
    room, generation: 3, load: async () => log,
    append: async () => {
      log.tail.push(substitute)
      log.head_seq += 1
      return { seq: log.head_seq }
    },
  })
  await sequence.catchUp()
  for (const doc of [client, other]) Y.applyUpdate(doc, Y.encodeStateAsUpdate(base))
  client.clientID = browserId
  other.clientID = 0x80000009

  // A record that lacks a dependency, committed in place of the submitted update, while the
  // submission claims that record's hash: the claim must not let it skip the full check.
  textOf(other).insert(0, 'X')
  const skipped = Y.encodeStateVector(other)
  textOf(other).insert(1, 'Y')
  const incomplete = Y.encodeStateAsUpdate(other, skipped)
  substitute = { seq: 41, payload: Buffer.from(incomplete).toString('base64'), sha256: sha256Hex(incomplete) }
  const before = Y.encodeStateVector(client)
  textOf(client).insert(0, 'A')
  const bytes = Y.encodeStateAsUpdate(client, before)
  await assert.rejects(sequence.submitUpdate({
    bytes, boundClientId: browserId, payload: Buffer.from(bytes).toString('base64'), sha256: substitute.sha256,
  }), { code: 'collaboration_update_mismatch' })
  assert.equal(sequence.appliedSeq, 40, 'nothing of the unproven record became visible')
  assert.doesNotMatch(textOf(room).toString(), /Y/)
  assert.equal(log.head_seq, 40)
  for (const doc of [room, base, client, other]) doc.destroy()
})

test('polling can move the base during preparation and the submit validates again before its only append', async (t) => {
  const base = fixture()
  const room = new Y.Doc()
  const client = new Y.Doc()
  const other = new Y.Doc()
  t.after(() => { for (const doc of [base, room, client, other]) doc.destroy() })
  const checkpoint = Y.encodeStateAsUpdate(base)
  for (const doc of [client, other]) Y.applyUpdate(doc, checkpoint)
  const log = { generation: 3, checkpoint_seq: 1, checkpoint: Buffer.from(checkpoint).toString('base64'), head_seq: 1, tail: [] }
  const calls = []
  const sequence = createRoomSequencer({
    room, generation: 3, maxBytes: 1 << 20, load: async () => log,
    append: async ({ baseSeq, sha256 }) => {
      calls.push(baseSeq)
      return { seq: 3, sha256 }
    },
  })
  await sequence.catchUp()
  client.clientID = browserId
  const vector = Y.encodeStateVector(base)
  textOf(client).insert(0, 'A')
  textOf(other).insert(0, 'B')
  const bytes = Y.encodeStateAsUpdate(client, vector)
  const committed = Y.encodeStateAsUpdate(other, vector)
  const poll = new Promise((resolve) => setImmediate(resolve)).then(() => {
    log.head_seq = 2
    log.tail = [{ seq: 2, sha256: sha256Hex(committed), payload: Buffer.from(committed).toString('base64') }]
    return sequence.catchUp()
  })
  const submit = sequence.submitUpdate({
    bytes, boundClientId: browserId, sha256: sha256Hex(bytes), payload: Buffer.from(bytes).toString('base64'),
  })
  await Promise.all([poll, submit])
  assert.deepEqual(calls, [2])
  assert.equal(sequence.appliedSeq, 3)
  assert.match(textOf(room).toString(), /^(AB|BA)/)
})

test('strict compaction publishes V2, which a subsequent lease and a room both replay', async (t) => {
  const base = fixture()
  const room = new Y.Doc()
  t.after(() => { base.destroy(); room.destroy() })
  const snapshot = {
    document: '42', generation: 3, protocol: 'yjs', profile: 'strict', schema_version: 1,
    state_format: 'yjs-update-v1', type: 'vaulter/rich-text', checkpoint_version: 5, lease_token: 'test',
    checkpoint: Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64'), checkpoint_seq: 10, head_seq: 10, tail: [],
  }
  const first = compactLease(snapshot)
  assert.equal(first.stateFormat, 'yjs-update-v2')

  const vector = Y.encodeStateVector(base)
  textOf(base).insert(0, 'New ')
  const edit = Y.encodeStateAsUpdate(base, vector)
  const newer = { ...snapshot, state_format: first.stateFormat, checkpoint: first.state, head_seq: 11,
    tail: [{ seq: 11, sha256: sha256Hex(edit), payload: Buffer.from(edit).toString('base64') }] }
  const second = compactLease(newer)
  assert.equal(second.stateFormat, first.stateFormat)
  assert.deepEqual(second.content, TiptapTransformer.fromYdoc(base, field))

  const sequence = createRoomSequencer({ room, generation: 3, load: async () => newer })
  await sequence.catchUp()
  assert.equal(sequence.appliedSeq, 11)
  assert.equal(textOf(room).toString(), textOf(base).toString())
})

test('heap pressure evicts the least recently used clean idle room and rejects admission when none can unload', async (t) => {
  const budget = 1024 * 1024
  let heap = 0
  const unloaded = []
  const pending = deferred()
  const store = createPersistence({
    conf: { maxHeapMb: 1 },
    heapUsed: () => heap,
    backend: { load: async () => ({ generation: 3 }), append: () => pending.promise },
  })
  const instance = new Hocuspocus({
    async afterUnloadDocument(payload) {
      unloaded.push(payload.documentName)
      heap -= budget
      await store.afterUnloadDocument(payload)
    },
  })
  const open = async (documentName) => {
    const document = new Document(documentName)
    t.after(() => { if (!document.isDestroyed) document.destroy() })
    await store.onLoadDocument({ documentName, document, instance })
    instance.documents.set(documentName, document)
    return document
  }
  const active = await open('active')
  active.addDirectConnection()
  const dirty = await open('dirty')
  const written = store.ledger.enqueue({
    documentName: dirty.name, updateId: 'in-flight', generation: 3, origin: 'server', token: 'writer',
    payload: 'AAA=', bytes: 2, sha256: 'hash',
  })
  const usedAgain = await open('used-again')
  await open('least-recent')
  await store.onDisconnect({ documentName: usedAgain.name })

  heap = budget
  const newRoom = await open('new')
  assert.deepEqual(unloaded, ['least-recent'])
  assert.equal(store.ledger.pendingCount(dirty.name), 1)
  usedAgain.addDirectConnection()
  newRoom.addDirectConnection()
  heap = budget
  await assert.rejects(open('refused'), { code: 4429 })
  assert.deepEqual(unloaded, ['least-recent'])
  assert.equal(instance.documents.size, 4)

  pending.resolve({ ok: true, ack: { seq: 1 } })
  await written.settled
})

test('relative evidence survives a shifted offset and detects an offline edit to the target', async () => {
  const base = fixture()
  const offline = new Y.Doc()
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(base))
  offline.clientID = browserId
  const offlineVector = Y.encodeStateVector(offline)
  const target = textOf(offline).toDelta().map(run => run.insert).join('').indexOf('15')
  textOf(offline).delete(target, 2)
  textOf(offline).insert(target, '20')
  const offlineBytes = Y.encodeStateAsUpdate(offline, offlineVector)
  const prepared = prepareOnCopy(base, {
    atomic_effects: [{ effect: 'replace_exact', block_id: 'terms', expected: '15', replacement: '30' }],
  }, 2, 'cmd-1')
  Y.applyUpdate(base, prepared.bytes)
  const proof = prepared.evidence.ranges[0]
  function log() {
    return {
      generation: 3, head_seq: 42, checkpoint_seq: 42,
      checkpoint: Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64'), tail: [],
    }
  }
  assert.deepEqual(await verifyCurrentRange(log(), proof), {
    text: '30', textPassed: true, marks: ['bold', 'link'], marksPassed: true,
  })
  base.clientID = browserId + 1
  textOf(base).insert(0, 'New: ')
  assert.equal((await verifyCurrentRange(log(), proof)).textPassed, true)
  Y.applyUpdate(base, offlineBytes)
  assert.equal((await verifyCurrentRange(log(), proof)).textPassed, false)
  offline.destroy()
  base.destroy()
})

test('an unrecognized Yjs transaction fences the strict room', async () => {
  const base = fixture()
  const room = new Y.Doc()
  let bypasses = 0
  const sequence = createRoomSequencer({
    room, generation: 3, onBypass: () => { bypasses++ },
    load: async () => ({
      generation: 3, checkpoint_seq: 40, head_seq: 40, tail: [],
      checkpoint: Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64'),
    }),
  })
  await sequence.catchUp()
  room.transact(() => textOf(room).insert(0, 'bypass'), { source: 'local' })
  await assert.rejects(sequence.catchUp(), { code: 'stale_owner' })
  assert.equal(bypasses, 1)
  assert.equal(sequence.appliedSeq, 40)
  room.destroy()
  base.destroy()
})

test('a missing sequence number prevents publishing later updates until the gap is filled', async (t) => {
  const base = fixture()
  const author = new Y.Doc()
  const room = new Y.Doc()
  t.after(() => { base.destroy(); author.destroy(); room.destroy() })

  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  Y.applyUpdate(author, Y.encodeStateAsUpdate(base))
  author.clientID = browserId

  const record = (seq, insertText) => {
    const vector = Y.encodeStateVector(author)
    textOf(author).insert(textOf(author).length, insertText)
    const bytes = Y.encodeStateAsUpdate(author, vector)
    return { seq, payload: Buffer.from(bytes).toString('base64'), sha256: sha256Hex(bytes) }
  }

  const r20 = record(20, ' [20]')
  const r21 = record(21, ' [21]')
  const r22 = record(22, ' [22]')

  let log = { generation: 4, checkpoint_seq: 19, head_seq: 19, checkpoint, tail: [] }
  const sequence = createRoomSequencer({ room, generation: 4, load: async () => log })
  t.after(() => sequence.close())
  await sequence.catchUp()
  assert.equal(sequence.appliedSeq, 19)

  // Drop position 20 while presenting 21 and 22: neither 21 nor 22 may be published.
  log = { generation: 4, checkpoint_seq: 19, head_seq: 22, checkpoint, tail: [r21, r22] }
  await assert.rejects(sequence.catchUp(), { code: 'log_gap' })
  assert.equal(sequence.appliedSeq, 19)
  assert.doesNotMatch(textOf(room).toString(), /\[21\]|\[22\]/)

  // Load the covering tail including 20: state converges exactly to the author document.
  log = { generation: 4, checkpoint_seq: 19, head_seq: 22, checkpoint, tail: [r20, r21, r22] }
  await sequence.catchUp()
  assert.equal(sequence.appliedSeq, 22)
  assert.equal(textOf(room).toString(), textOf(author).toString())
})

test('strict room derives edit positions from the accepted branch and ignores caller attribution', async (t) => {
  const base = fixture()
  const room = new Y.Doc()
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64')
  const seen = []
  const sequence = createRoomSequencer({
    room, generation: 3,
    load: async () => ({ generation: 3, checkpoint, checkpoint_seq: 1, head_seq: 1, tail: [] }),
    append: async update => {
      seen.push(update.editRanges)
      return { seq: seen.length + 1 }
    },
  })
  t.after(() => { sequence.close(); room.destroy(); base.destroy() })
  await sequence.catchUp()
  base.clientID = browserId
  for (const edit of [text => text.insert(4, 'secret'), text => text.delete(5, 2), text => text.format(0, 2, { italic: {} })]) {
    const vector = Y.encodeStateVector(base)
    edit(textOf(base))
    const bytes = Y.encodeStateAsUpdate(base, vector)
    await sequence.submitUpdate({ bytes, boundClientId: browserId, sha256: sha256Hex(bytes), editRanges: { actor: 'forged' } })
  }
  const range = { path: [0, 0], unit: 'text', offset: 4, insert: 6, remove: 0, format: 0, block_id: 'terms' }
  assert.deepEqual(seen, [
    { ranges: [range], truncated: false },
    { ranges: [{ ...range, offset: 5, insert: 0, remove: 2 }], truncated: false },
    { ranges: [{ ...range, offset: 0, insert: 0, format: 2 }], truncated: false },
  ])
})
