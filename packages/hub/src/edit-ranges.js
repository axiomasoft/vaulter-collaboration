import * as Y from 'yjs'
import { FIELD } from './schema.js'

const BLOCK_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

function safeBlockId(value) {
  return typeof value === 'string' && BLOCK_ID_RE.test(value) ? value : null
}

function enclosingBlockId(node) {
  let cursor = node
  while (cursor instanceof Y.XmlElement || cursor instanceof Y.XmlText) {
    if (cursor instanceof Y.XmlElement) {
      const id = safeBlockId(cursor.getAttribute('blockId'))
      if (id) return id
    }
    cursor = cursor.parent
  }
  return null
}

function insertedBlockId(insert) {
  if (!Array.isArray(insert) || insert.length !== 1) return null
  const item = insert[0]
  return item instanceof Y.XmlElement ? safeBlockId(item.getAttribute('blockId')) : null
}

// Observe only the actual scratch transaction. Positions refer to this edit's
// base, not to the final checkpoint. Never send text, attributes or actor data
// (only opaque validated blockId markers when present).
export function applyWithEditRanges(doc, bytes, origin) {
  const root = doc.getXmlFragment(FIELD)
  // Capture identity before Yjs discards the attributes of deleted elements.
  const before = root.toArray().map(node => insertedBlockId([node]))
  const ranges = []
  let truncated = false
  function collect(events) {
    const ambiguous = new Set()
    const seen = new Set()
    for (const id of before) {
      if (id && seen.has(id)) ambiguous.add(id)
      seen.add(id)
    }
    seen.clear()
    const stack = [root]
    while (stack.length) {
      const parent = stack.pop()
      for (const node of parent.toArray()) {
        if (!(node instanceof Y.XmlElement)) continue
        const id = safeBlockId(node.getAttribute('blockId'))
        if (id && seen.has(id)) ambiguous.add(id)
        seen.add(id)
        stack.push(node)
      }
    }
    for (const event of events) {
      if (event.changes.keys.has('blockId')) ambiguous.add(enclosingBlockId(event.target))
    }
    for (const event of events) {
      const path = event.path
      if (path.length > 12 || !path.every(Number.isSafeInteger)) { truncated = true; continue }
      const unit = event.target instanceof Y.XmlText ? 'text' : 'node'
      const targetBlockId = enclosingBlockId(event.target)
      let offset = 0
      function add(insert, remove, format, blockId = targetBlockId) {
        if (ranges.length >= 12) { truncated = true; return }
        const entry = { path, unit, offset, insert, remove, format }
        if (blockId && !ambiguous.has(blockId)) entry.block_id = blockId
        ranges.push(entry)
      }
      if (event.changes.keys.size) add(0, 0, 0)
      for (const change of event.delta) {
        if (change.retain) {
          if (change.attributes) add(0, 0, change.retain)
          offset += change.retain
        } else if (change.delete) {
          const removed = event.target === root && change.delete === 1 ? before[offset] : null
          add(0, change.delete, 0, removed && !seen.has(removed) ? removed : targetBlockId)
          offset += change.delete
        } else if (change.insert) {
          const blockId = unit === 'node' ? (insertedBlockId(change.insert) ?? targetBlockId) : targetBlockId
          add(change.insert.length ?? 1, 0, 0, blockId)
        }
      }
    }
  }
  root.observeDeep(collect)
  try {
    Y.applyUpdate(doc, bytes, origin)
  } finally {
    root.unobserveDeep(collect)
  }
  return ranges.length || truncated ? { ranges, truncated } : undefined
}
