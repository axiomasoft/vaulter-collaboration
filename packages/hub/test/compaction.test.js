import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { TiptapTransformer } from '@hocuspocus/transformer'
import { compactLease, CompactionError, REFUSAL } from '../src/compaction.js'
import { buildSeed, sha256Hex } from '../src/persistence.js'
import { extensionsFor, FIELD } from '../src/schema.js'
import { createWorker, OUTCOME } from '../src/worker.js'

// The compaction of one lease entry: a new Y.Doc gets the checkpoint C, then
// the tail (C, H] in seq order; the state it publishes equals applying every update to the
// checkpoint, its JSON projection passes the TipTap schema whole, and it covers exactly (C, H]. A
// lease it cannot turn into a faithful checkpoint is refused, so nothing is published.

const TYPE = 'vaulter/rich-text'

function b64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

function paragraphs(...texts) {
  return { type: 'doc', content: texts.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })) }
}

/** The Yjs state of a TipTap JSON document, as the hub seeds one. */
function stateOf(json) {
  const document = TiptapTransformer.toYdoc(json, FIELD, extensionsFor(TYPE))
  const state = Y.encodeStateAsUpdate(document)
  document.destroy()

  return state
}

/**
 * The update of a client that loaded `base` on a Y.Doc of its own and inserted one block (a
 * paragraph unless `nodeName` says otherwise) holding `text` at `index`.
 */
function clientEdit(base, index, text, { nodeName = 'paragraph', attributes = {} } = {}) {
  const client = new Y.Doc()
  Y.applyUpdate(client, base)
  const before = Y.encodeStateVector(client)
  const block = new Y.XmlElement(nodeName)

  for (const [name, value] of Object.entries(attributes)) {
    block.setAttribute(name, value)
  }

  block.insert(0, [new Y.XmlText(text)])
  client.getXmlFragment(FIELD).insert(index, [block])
  const update = Y.encodeStateAsUpdate(client, before)
  client.destroy()

  return update
}

function record(seq, update) {
  return { seq, update_id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, payload: b64(update) }
}

/** A lease entry as POST compaction/lease answers it. */
function lease(overrides = {}) {
  return {
    document: '42',
    generation: 3,
    lease_token: 'lease-token',
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    checkpoint_seq: 4,
    head_seq: 4,
    checkpoint_version: 9,
    type: TYPE,
    schema_version: 1,
    protocol: 'yjs',
    state_format: 'yjs-update-v1',
    checkpoint: null,
    content: null,
    tail: [],
    ...overrides,
  }
}

function documentOf(update) {
  const document = new Y.Doc()
  Y.applyUpdate(document, update)

  return document
}

/** The text of each top-level block of a TipTap JSON document. */
function blockTexts(json) {
  return (json.content ?? []).map((block) => (block.content ?? []).map((node) => node.text ?? '').join(''))
}

function refusedWith(reason, pattern = null) {
  return (error) => {
    assert.ok(error instanceof CompactionError, `expected a CompactionError, got ${error}`)
    assert.equal(error.reason, reason)
    if (pattern) {
      assert.match(error.message, pattern)
    }

    return true
  }
}

test('seeding and compaction preserve review marks and checkpoint the shared structural records', (t) => {
  const content = paragraphs('Marked')
  const mark = { type: 'reviewSuggestion', attrs: {
    suggestionId: 'suggestion', kind: 'mark_change', author: '42', groupId: 'group', parentId: 'parent',
    markName: 'bold', markAttrs: {}, operation: 'added',
  } }
  content.content[0].content[0].marks = [mark]
  const document = documentOf(buildSeed({ type: TYPE, content }, 123))
  t.after(() => document.destroy())
  const records = 'vaulter:reviewStructure:default'
  const entry = { order: 1, record: {
    suggestionId: 'suggestion', groupId: 'group', author: '42', blockId: 'block',
    kind: 'mark_change', payload: { markName: 'bold', markAttrs: {}, operation: 'added' },
  } }
  document.getMap(records).set('suggestion', entry)
  const compacted = compactLease(lease({ checkpoint: b64(Y.encodeStateAsUpdate(document)) }))
  const checkpoint = documentOf(Buffer.from(compacted.state, 'base64'))
  t.after(() => checkpoint.destroy())
  assert.deepEqual(compacted.content.content[0].content[0].marks, [mark])
  assert.deepEqual(checkpoint.getMap(records).get('suggestion'), entry)
})

test('merges the checkpoint and three clients\' updates from their own Y.Docs into the state Y.mergeUpdates gives', () => {
  const base = stateOf(paragraphs('Stored one', 'Stored two'))
  const alice = clientEdit(base, 0, 'Alice')
  const bob = clientEdit(base, 1, 'Bob', { nodeName: 'heading', attributes: { level: 2 } })
  const carol = clientEdit(base, 2, 'Carol')
  // Out of seq order on purpose: the merge follows seq.
  const entry = lease({ checkpoint: b64(base), checkpoint_seq: 4, head_seq: 7, tail: [record(6, bob), record(7, carol), record(5, alice)] })

  const compacted = compactLease(entry)

  const expected = documentOf(Y.mergeUpdates([base, alice, bob, carol]))
  const actual = documentOf(Buffer.from(compacted.state, 'base64'))
  assert.deepEqual(Y.encodeStateVector(actual), Y.encodeStateVector(expected))
  assert.deepEqual(TiptapTransformer.fromYdoc(actual, FIELD), TiptapTransformer.fromYdoc(expected, FIELD))
  assert.deepEqual(compacted.content, TiptapTransformer.fromYdoc(expected, FIELD))
  assert.deepEqual([...blockTexts(compacted.content)].sort(), ['Alice', 'Bob', 'Carol', 'Stored one', 'Stored two'])
  assert.equal(compacted.content.content.find((block) => block.type === 'heading')?.attrs?.level, 2)
  assert.deepEqual(
    { document: compacted.document, generation: compacted.generation, leaseToken: compacted.leaseToken, coveredFrom: compacted.coveredFrom, coveredThrough: compacted.coveredThrough, expectedCheckpointVersion: compacted.expectedCheckpointVersion, updates: compacted.updates },
    { document: '42', generation: 3, leaseToken: 'lease-token', coveredFrom: 4, coveredThrough: 7, expectedCheckpointVersion: 9, updates: 3 },
  )
  assert.deepEqual({ protocol: compacted.protocol, stateFormat: compacted.stateFormat, schemaVersion: compacted.schemaVersion, type: compacted.type }, { protocol: 'yjs', stateFormat: 'yjs-update-v1', schemaVersion: 1, type: TYPE })
  assert.equal(compacted.bytes, Buffer.from(compacted.state, 'base64').length)
  expected.destroy()
  actual.destroy()
})

test('replays a log without checkpoint from its first record, the seed, and never seeds from the lease\'s JSON', () => {
  const seed = stateOf(paragraphs('Seeded'))
  const edit = clientEdit(seed, 1, 'Edited')
  const entry = lease({
    checkpoint: null,
    checkpoint_seq: 0,
    head_seq: 2,
    content: paragraphs('Seeded'),
    tail: [record(1, seed), record(2, edit)],
  })

  const compacted = compactLease(entry)

  assert.deepEqual(blockTexts(compacted.content), ['Seeded', 'Edited'])
  assert.equal(compacted.coveredFrom, 0)
  assert.equal(compacted.coveredThrough, 2)
})

test('republishes the checkpoint of a drained generation whose tail is empty, covering (C, C]', () => {
  const base = stateOf(paragraphs('Only the checkpoint'))
  const compacted = compactLease(lease({ checkpoint: b64(base), checkpoint_seq: 4, head_seq: 4, tail: [] }))
  const actual = documentOf(Buffer.from(compacted.state, 'base64'))

  assert.deepEqual(Y.encodeStateVector(actual), Y.encodeStateVector(documentOf(base)))
  assert.deepEqual(blockTexts(compacted.content), ['Only the checkpoint'])
  assert.equal(compacted.coveredFrom, 4)
  assert.equal(compacted.coveredThrough, 4)
  actual.destroy()
})

test('refuses a tail that does not hold (C, H] record by record', () => {
  const base = stateOf(paragraphs('Stored'))
  const first = clientEdit(base, 0, 'one')
  const second = clientEdit(base, 0, 'two')
  const third = clientEdit(base, 0, 'three')

  // A gap: seq 6 is missing, yet H = 7 would be covered (and its payload deleted).
  assert.throws(() => compactLease(lease({ checkpoint: b64(base), head_seq: 7, tail: [record(5, first), record(7, third)] })), refusedWith(REFUSAL.INCOMPLETE_TAIL))
  // The tail stops short of H.
  assert.throws(() => compactLease(lease({ checkpoint: b64(base), head_seq: 7, tail: [record(5, first), record(6, second)] })), refusedWith(REFUSAL.INCOMPLETE_TAIL))
  // A record past H.
  assert.throws(() => compactLease(lease({ checkpoint: b64(base), head_seq: 6, tail: [record(5, first), record(6, second), record(7, third)] })), refusedWith(REFUSAL.INCOMPLETE_TAIL))
  // A record the checkpoint already covers.
  assert.throws(() => compactLease(lease({ checkpoint: b64(base), head_seq: 5, tail: [record(4, first), record(5, second)] })), refusedWith(REFUSAL.INCOMPLETE_TAIL))
})

test('refuses an empty log: its state would erase the document', () => {
  assert.throws(() => compactLease(lease({ checkpoint: null, checkpoint_seq: 0, head_seq: 0, content: paragraphs('Stored JSON'), tail: [] })), refusedWith(REFUSAL.EMPTY_LOG))
})

test('refuses a lease entry without its lease token, counters or tail', () => {
  const base = b64(stateOf(paragraphs('Stored')))

  assert.throws(() => compactLease(lease({ checkpoint: base, lease_token: '' })), refusedWith(REFUSAL.INVALID_LEASE, /lease_token/))
  assert.throws(() => compactLease(lease({ checkpoint: base, head_seq: 2, checkpoint_seq: 4 })), refusedWith(REFUSAL.INVALID_LEASE, /head_seq/))
  assert.throws(() => compactLease(lease({ checkpoint: base, checkpoint_version: null })), refusedWith(REFUSAL.INVALID_LEASE, /checkpoint_version/))
  assert.throws(() => compactLease(lease({ checkpoint: base, tail: null })), refusedWith(REFUSAL.INVALID_LEASE, /tail/))
  assert.throws(() => compactLease(lease({ checkpoint: base, head_seq: 5, tail: [{ seq: 5, update_id: 'x' }] })), refusedWith(REFUSAL.INVALID_LEASE, /payload/))
})

test('refuses an update Yjs cannot read', () => {
  const base = stateOf(paragraphs('Stored'))

  assert.throws(() => compactLease(lease({ checkpoint: b64(base), head_seq: 5, tail: [record(5, new Uint8Array([1]))] })), refusedWith(REFUSAL.INVALID_UPDATE))
})

test('standard compaction reports a missing sync dependency and preserves the edit once it arrives', async () => {
  const missing = stateOf(paragraphs('Synced'))
  const edit = clientEdit(missing, 1, 'Acknowledged')
  const entry = lease({ profile: 'standard', checkpoint_seq: 0, head_seq: 1, tail: [record(1, edit)] })
  const errors = []
  const published = []
  const worker = createWorker({
    backend: {
      leaseCompaction: () => ({ ok: true, entries: [entry] }),
      publishCheckpoint(checkpoint) {
        published.push(checkpoint)
        return { ok: true }
      },
    },
    log: { error: (message) => errors.push(message) },
  })

  const { results } = await worker.runOnce()
  assert.equal(results[0].outcome, OUTCOME.FAILED)
  assert.equal(results[0].reason, REFUSAL.INVALID_UPDATE)
  assert.match(errors[0], /unresolved dependencies/)
  assert.equal(worker.stats().failures, 1)
  assert.equal(published.length, 0)

  const recovered = compactLease({ ...entry, head_seq: 2, tail: [...entry.tail, record(2, missing)] })
  assert.deepEqual(blockTexts(recovered.content), ['Synced', 'Acknowledged'])
})

test('standard compaction refuses a delete whose target is missing', () => {
  const client = documentOf(stateOf(paragraphs('Missing')))
  const before = Y.encodeStateVector(client)
  client.getXmlFragment(FIELD).delete(0, 1)
  const deletion = Y.encodeStateAsUpdate(client, before)
  client.destroy()
  const entry = lease({ checkpoint_seq: 0, head_seq: 1, tail: [record(1, deletion)] })
  assert.throws(() => compactLease(entry), refusedWith(REFUSAL.INVALID_UPDATE, /unresolved dependencies/))
})

test('strict compaction still refuses a correctly hashed edit with missing structs', () => {
  const edit = clientEdit(stateOf(paragraphs('Missing')), 1, 'Dependent')
  const tail = [{ ...record(1, edit), sha256: sha256Hex(edit) }]
  const entry = lease({ profile: 'strict', checkpoint_seq: 0, head_seq: 1, tail })
  assert.throws(() => compactLease(entry), refusedWith(REFUSAL.INVALID_UPDATE, /unresolved dependencies/))
})

test('refuses a projection that would lose an attribute the TipTap schema does not declare', () => {
  const base = stateOf(paragraphs('Stored'))
  const edit = clientEdit(base, 1, 'Tagged', { attributes: { 'data-secret': 'keep-me' } })

  assert.throws(
    () => compactLease(lease({ checkpoint: b64(base), head_seq: 5, tail: [record(5, edit)] })),
    refusedWith(REFUSAL.PROJECTION_LOSS, /paragraph\.data-secret/),
  )
})

test('refuses a projection with a node the TipTap schema does not know', () => {
  const base = stateOf(paragraphs('Stored'))
  const edit = clientEdit(base, 1, 'Unknown block', { nodeName: 'callout' })

  assert.throws(() => compactLease(lease({ checkpoint: b64(base), head_seq: 5, tail: [record(5, edit)] })), refusedWith(REFUSAL.PROJECTION_LOSS, /callout/))
})

test('refuses a document type the hub has no TipTap schema for', () => {
  const base = stateOf(paragraphs('Stored'))

  assert.throws(() => compactLease(lease({ checkpoint: b64(base), type: 'vaulter/spreadsheet' })), refusedWith(REFUSAL.UNKNOWN_TYPE, /vaulter\/spreadsheet/))
})

test('strict compaction verifies each ordered record and refuses a late corrupt tail', () => {
  const base = stateOf(paragraphs('base'))
  const update = clientEdit(base, 1, 'accepted')
  const good = { ...record(5, update), sha256: sha256Hex(update) }
  const input = lease({ checkpoint: b64(base), head_seq: 5, profile: 'strict', tail: [good] })
  assert.deepEqual(blockTexts(compactLease(input).content), ['base', 'accepted'])
  const invalid = { ...record(6, update), sha256: '0'.repeat(64) }
  assert.throws(() => compactLease({ ...input, head_seq: 6, tail: [invalid, good] }), refusedWith(REFUSAL.INVALID_UPDATE, /journal hash/))
})

test('legacy rich text and markdown load V1 or V2 checkpoints followed by the same V1 tail', () => {
  const base = stateOf(paragraphs('Stored'))
  const update = clientEdit(base, 1, 'Edited')
  for (const type of [TYPE, 'vaulter/markdown']) {
    for (const v2 of [false, true]) {
      const checkpoint = b64(v2 ? Y.convertUpdateFormatV1ToV2(base) : base)
      const result = compactLease(lease({
        type, checkpoint, head_seq: 5, state_format: v2 ? 'yjs-update-v2' : 'yjs-update-v1',
        profile: 'strict', tail: [{ ...record(5, update), sha256: sha256Hex(update) }],
      }))
      assert.deepEqual(blockTexts(result.content), ['Stored', 'Edited'])
      assert.equal(result.stateFormat, 'yjs-update-v2')
    }
  }
})

test('strict host compaction reopens a V2 checkpoint, applies a V1 deletion and refuses unknown or lossy bindings', () => {
  const projection = {
    documentType: 'fixture/items', schemaVersion: 1, stateFormat: 'yjs-update-v2',
    seed(doc, snapshot) { doc.getMap('items').set('a', snapshot.items.a) },
    project(doc, ctx) { return { items: Object.fromEntries(ctx.readMapRoot('items', ['items'])) } },
  }
  const input = lease({
    type: projection.documentType, profile: 'strict', state_format: projection.stateFormat,
    checkpoint_seq: 0, head_seq: 1, content: { items: { a: 10 } },
  })
  const seed = buildSeed(input, 2, [projection])
  input.tail = [{ ...record(1, seed), sha256: sha256Hex(seed) }]
  const first = compactLease(input, [projection])
  assert.deepEqual(first.content, input.content)
  const client = new Y.Doc()
  Y.applyUpdateV2(client, Buffer.from(first.state, 'base64'))
  const vector = Y.encodeStateVector(client)
  client.getMap('items').delete('a')
  const deletion = Y.encodeStateAsUpdate(client, vector)
  client.destroy()
  const next = {
    ...input, checkpoint_seq: 1, head_seq: 2, checkpoint: first.state,
    tail: [{ ...record(2, deletion), sha256: sha256Hex(deletion) }],
  }
  assert.deepEqual(compactLease(next, [projection]).content, { items: {} })
  assert.throws(() => compactLease(next), refusedWith(REFUSAL.UNKNOWN_TYPE))
  assert.throws(() => compactLease({ ...next, schema_version: 2 }, [projection]), refusedWith(REFUSAL.UNKNOWN_TYPE))
  assert.throws(() => compactLease(next, [{ ...projection, project() { throw new Error() } }]), refusedWith(REFUSAL.PROJECTION_LOSS))
})
