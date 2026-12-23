import * as Y from 'yjs'
import { FIELD } from './schema.js'

// Observe only the actual scratch transaction. Positions refer to this edit's
// base, not to the final checkpoint. Never send text, attributes or actor data.
export function applyWithEditRanges(doc, bytes, origin) {
  const root = doc.getXmlFragment(FIELD)
  const ranges = []
  let truncated = false
  function collect(events) {
    for (const event of events) {
      const path = event.path
      if (path.length > 12 || !path.every(Number.isSafeInteger)) { truncated = true; continue }
      const unit = event.target instanceof Y.XmlText ? 'text' : 'node'
      let offset = 0
      function add(insert, remove, format) {
        if (ranges.length >= 12) { truncated = true; return }
        ranges.push({ path, unit, offset, insert, remove, format })
      }
      if (event.changes.keys.size) add(0, 0, 0)
      for (const change of event.delta) {
        if (change.retain) {
          if (change.attributes) add(0, 0, change.retain)
          offset += change.retain
        } else if (change.delete) {
          add(0, change.delete, 0)
          offset += change.delete
        } else if (change.insert) {
          add(change.insert.length ?? 1, 0, 0)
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
