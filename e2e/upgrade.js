import * as Y from 'yjs'

// Only the isolated stand resolves these aliases, each to an unpacked release artifact.
const previous = location.search === '?previous'
const api = previous ? await import('@previous-client') : await import('@candidate-client')
let vm
const scope = { tenant: 'upgrade-stand', actor: 'user:1' }

function append(doc, value) {
  const block = new Y.XmlElement('paragraph')
  block.insert(0, [new Y.XmlText(value)])
  doc.getXmlFragment('default').push([block])
}

window.upgrade = {
  async open(descriptor) {
    vm = api.useCollaboration(descriptor.node_id, {
      client: { documents: { collaborationSession: async () => descriptor } },
      draftPersistence: scope,
    })
    await vm.connect()
  },
  ready: () => vm.connected.value && !vm.readOnly.value,
  edit: text => append(vm.doc.value, text),
  content: () => vm.doc.value.getXmlFragment('default').toString(),
  saved: () => vm.status.value === 'saved',
  draft: () => vm.draft.value ? api.inspectDraft(vm.draft.value).text : null,
  close: () => vm.dispose(),
  async legacyDraft({ node, generation, text }) {
    // Pre-branch records used one key per generation. Rebuild the old on-disk fixture
    // independently of whether that particular client offered automatic persistence.
    const doc = new Y.Doc()
    append(doc, text)
    const bytes = Y.encodeStateAsUpdate(doc)
    doc.destroy()
    const value = {
      generation, bytes: bytes.length, updatedAt: new Date().toISOString(),
      envelopes: [JSON.stringify({ b: btoa(String.fromCharCode(...bytes)) })],
    }
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('vaulter-collaboration-drafts', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('drafts')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction('drafts', 'readwrite')
        tx.objectStore('drafts').add(value, [JSON.stringify(scope.tenant), scope.actor, node, generation])
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        db.close()
      }
    })
  },
}
