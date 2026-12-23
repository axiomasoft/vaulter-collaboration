import assert from 'node:assert/strict'
import test from 'node:test'
import * as Y from 'yjs'
import { applyWithEditRanges } from '../src/edit-ranges.js'
import { FIELD } from '../src/schema.js'

function makeParagraph(text, blockId) {
  const p = new Y.XmlElement('paragraph')
  if (blockId) p.setAttribute('blockId', blockId)
  p.insert(0, [new Y.XmlText(text)])
  return p
}

test('captures enclosing blockId on text edits and stays accurate after paragraph insert above', () => {
  const base = new Y.Doc()
  base.getXmlFragment(FIELD).insert(0, [
    makeParagraph('First line', 'blk-1'),
    makeParagraph('Second line', 'blk-2'),
  ])
  const snapshot = Y.encodeStateAsUpdate(base)

  // Peer inserts a paragraph above blk-2.
  const peer = new Y.Doc()
  Y.applyUpdate(peer, snapshot)
  const vPeer = Y.encodeStateVector(peer)
  peer.getXmlFragment(FIELD).insert(0, [makeParagraph('Inserted above', 'blk-0')])
  const peerBytes = Y.encodeStateAsUpdate(peer, vPeer)

  const scratch = new Y.Doc()
  Y.applyUpdate(scratch, snapshot)
  const peerRanges = applyWithEditRanges(scratch, peerBytes, 'test')
  assert.deepEqual(peerRanges, {
    ranges: [{ path: [], unit: 'node', offset: 0, insert: 1, remove: 0, format: 0, block_id: 'blk-0' }],
    truncated: false,
  })

  // Original author edits blk-2 after the insert above.
  const author = new Y.Doc()
  Y.applyUpdate(author, Y.encodeStateAsUpdate(scratch))
  const vAuthor = Y.encodeStateVector(author)
  const target = author.getXmlFragment(FIELD).get(2)
  target.get(0).insert(0, 'Secret ')
  const authorBytes = Y.encodeStateAsUpdate(author, vAuthor)

  const authorRanges = applyWithEditRanges(scratch, authorBytes, 'test')
  assert.deepEqual(authorRanges, {
    ranges: [{ path: [2, 0], unit: 'text', offset: 0, insert: 7, remove: 0, format: 0, block_id: 'blk-2' }],
    truncated: false,
  })
  // Never emit text or actor fields.
  assert.equal(JSON.stringify(authorRanges).includes('Secret'), false)
})

test('omits block_id when block has none or contains unsafe characters', () => {
  const base = new Y.Doc()
  base.getXmlFragment(FIELD).insert(0, [
    makeParagraph('Plain'),
    makeParagraph('Unsafe', 'bad id with spaces/<script>'),
  ])
  const snapshot = Y.encodeStateAsUpdate(base)

  const editor = new Y.Doc()
  Y.applyUpdate(editor, snapshot)
  const v = Y.encodeStateVector(editor)
  editor.getXmlFragment(FIELD).get(0).get(0).insert(5, '!')
  editor.getXmlFragment(FIELD).get(1).get(0).insert(6, '?')
  const bytes = Y.encodeStateAsUpdate(editor, v)

  const scratch = new Y.Doc()
  Y.applyUpdate(scratch, snapshot)
  const result = applyWithEditRanges(scratch, bytes, 'test')
  assert.equal(result.truncated, false)
  assert.equal(result.ranges.length, 2)
  assert.equal('block_id' in result.ranges[0], false)
  assert.equal('block_id' in result.ranges[1], false)
})

test('tracks whole-node deletions and truncates cleanly past 12 ranges', () => {
  const base = new Y.Doc()
  base.getXmlFragment(FIELD).insert(0, Array.from({ length: 15 }, (_, i) => makeParagraph(`Row ${i}`, `blk-${i}`)))
  const snapshot = Y.encodeStateAsUpdate(base)

  // Whole-node deletion emits a node range without text leakage.
  const delDoc = new Y.Doc()
  Y.applyUpdate(delDoc, snapshot)
  const vDel = Y.encodeStateVector(delDoc)
  delDoc.getXmlFragment(FIELD).delete(2, 1)
  const scratchDel = new Y.Doc()
  Y.applyUpdate(scratchDel, snapshot)
  const delRanges = applyWithEditRanges(scratchDel, Y.encodeStateAsUpdate(delDoc, vDel), 'test')
  assert.deepEqual(delRanges, {
    ranges: [{ path: [], unit: 'node', offset: 2, insert: 0, remove: 1, format: 0, block_id: 'blk-2' }],
    truncated: false,
  })

  // More than 12 separate block edits sets truncated: true and caps at 12.
  const manyDoc = new Y.Doc()
  Y.applyUpdate(manyDoc, snapshot)
  const vMany = Y.encodeStateVector(manyDoc)
  manyDoc.transact(() => {
    for (let i = 0; i < 15; i++) {
      manyDoc.getXmlFragment(FIELD).get(i).get(0).insert(0, '+')
    }
  })
  const scratchMany = new Y.Doc()
  Y.applyUpdate(scratchMany, snapshot)
  const manyRanges = applyWithEditRanges(scratchMany, Y.encodeStateAsUpdate(manyDoc, vMany), 'test')
  assert.equal(manyRanges.truncated, true)
  assert.equal(manyRanges.ranges.length, 12)
})

test('never binds a duplicate or reassigned identity to the editing actor', () => {
  const base = new Y.Doc()
  const root = base.getXmlFragment(FIELD)
  root.insert(0, [makeParagraph('A', 'a'), makeParagraph('B', 'b')])
  const scratch = new Y.Doc()
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(base))
  const v = Y.encodeStateVector(base)
  root.get(0).setAttribute('blockId', 'b')
  root.get(1).get(0).insert(1, '!')
  const result = applyWithEditRanges(scratch, Y.encodeStateAsUpdate(base, v), 'test')
  assert.ok(result.ranges.length)
  assert.ok(result.ranges.every(r => !r.block_id))
})
