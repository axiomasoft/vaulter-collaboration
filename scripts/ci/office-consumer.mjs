// Copy into the clean app containing the three npm archives and happy-dom.
// No Hub runs here. Exercise the installed Vue components and their HTTP clients.
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'

const win = new Window()
globalThis.window = win
for (const name of ['document', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'MutationObserver']) {
  globalThis[name] = win[name]
}
const { createApp, h, nextTick } = await import('vue')
const { createVaulterClient, VaulterDocumentNode, VaulterPlugin } = await import('@vaulter/vue')
const { createCollaborationAdapter, CollaborationCompatibilityError } = await import('@vaulter/vue-collaboration')
const { createWorkbooksClient } = await import('@vaulter/sheets-vue')

const session = { endpoint: 'ws://127.0.0.1:1', generation: 1, mode: 'write', token: 'test' }
const calls = []
let providers = 0
const collaboration = createCollaborationAdapter({
  providers: { createHocuspocusProvider() { providers += 1; throw new Error('Unexpected text provider') } },
})
const content = { type: 'doc', content: [] }
const edited = { type: 'doc', content: [{ type: 'paragraph' }] }

async function openText(kind) {
  const calls = []
  const client = createVaulterClient({
    async fetch(url, { method, headers, body }) {
      calls.push([method, url])
      if (url.endsWith('/collaboration/session')) {
        if (kind === 'disabled') return Response.json({ code: 'collaboration_unavailable' }, { status: 409 })
        return Response.json({ data: { ...session, protocol: 'yjs', version: 'yjs/1' } })
      }
      if (method === 'PUT') {
        assert.equal(new Headers(headers).get('If-Match'), '"42.0.1"')
        assert.deepEqual(JSON.parse(body), { content: edited })
      }
      return Response.json({ data: {
        type: 'richtext', schema_version: 1, collab_epoch: 0, revision_id: null,
        state_version: method === 'PUT' ? 2 : 1, content: method === 'PUT' ? edited : content,
        etag: method === 'PUT' ? '"42.0.2"' : '"42.0.1"',
      } })
    },
  })
  const node = {
    id: '42', abilities: { edit: true },
    presentation: { document_type: 'vaulter/rich-text', capabilities: { collaborative: kind !== 'snapshot' } },
  }
  let editor, failure
  const app = createApp(() => h(VaulterDocumentNode, {
    node, onCollaborationFailed(error) { failure = error },
  }, { default(props) { editor = props; return h('div') } }))
  app.use(VaulterPlugin, { client, collaboration })
  app.mount(document.createElement('div'))
  try {
    await new Promise(resolve => setImmediate(resolve))
    await nextTick()
    assert.equal(editor.collaborative, false)
    assert.equal(editor.readonly, kind === 'incompatible')
    assert.deepEqual(editor.content, content)
    editor.setContent(edited)
    await editor.flush()
    const expected = [['GET', '/api/vaulter/v1/documents/42/content']]
    if (kind !== 'snapshot') expected.unshift(['POST', '/api/vaulter/v1/documents/42/collaboration/session'])
    if (kind === 'incompatible') {
      assert(failure instanceof CollaborationCompatibilityError)
      assert.equal(failure.code, 'unsupported_version')
    } else {
      expected.push(['PUT', '/api/vaulter/v1/documents/42/content'])
      assert.equal(failure, undefined)
    }
    assert.deepEqual(calls, expected)
  } finally {
    app.unmount()
  }
}

for (const kind of ['snapshot', 'disabled', 'incompatible']) await openText(kind)
const books = createWorkbooksClient({
  async fetch(url, { method }) {
    calls.push([method, url])
    return Response.json({ data: session })
  },
})
const workbookSession = await books.realtimeSession('71')
assert.deepEqual(calls, [['POST', '/api/vaulter-sheets/v1/workbooks/71/realtime/session']])
assert.deepEqual(workbookSession, session)
await assert.rejects(collaboration.open('71', {
  client: { documents: { collaborationSession: async () => workbookSession } },
}), { code: 'unsupported_protocol' })
assert.equal(providers, 0)
await win.happyDOM.close()
console.log('PASS snapshot and disabled module autosave, incompatible session read-only, independent Sheets session')
