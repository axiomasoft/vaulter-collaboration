import { afterEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { watch } from 'vue'
import { inspectDraft, sessionEnd, useCollaboration, type CollaborationDraft } from '../src'
import { clientFor, fakeProvider, flush, hocuspocusSession } from './support/fakes'

const scope = { tenant: 'a', actor: 'user:1' }
const writable = hocuspocusSession()
const incompatible = hocuspocusSession({ version: 'yjs/1' })
const sessions: ReturnType<typeof useCollaboration>[] = []

function editor(request: ReturnType<typeof vi.fn>, stored = false) {
  const hubs: ReturnType<typeof fakeProvider>[] = []
  const vm = useCollaboration('42', {
    client: clientFor(request), supportedSchemaVersion: 1,
    draftPersistence: stored ? scope : undefined,
    providers: { createHocuspocusProvider() {
      const hub = fakeProvider()
      hubs.push(hub)
      return hub.handle
    } },
  })
  sessions.push(vm)
  return { vm, hubs, edit: (text: string) => vm.doc.value.getText('t').insert(0, text) }
}

function storage() {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('IDBKeyRange', IDBKeyRange)
}

async function storedTexts(): Promise<string[]> {
  const drafts = await new Promise<CollaborationDraft[]>((resolve, reject) => {
    const open = indexedDB.open('vaulter-collaboration-drafts')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const rows = db.transaction('drafts').objectStore('drafts').getAll()
      rows.onsuccess = () => resolve(rows.result)
      rows.onerror = () => reject(rows.error)
      db.close()
    }
  })
  return drafts.map(draft => inspectDraft(draft).text)
}

afterEach(() => {
  for (const vm of sessions.splice(0)) vm.dispose()
  vi.unstubAllGlobals()
})

describe('Recovery across superseded or incompatible renewals', () => {
  it.each(['1', '2'])('preserves edits on 401 and restores only for the original actor (returning sub %s)', async (sub) => {
    storage()
    const grant = (sub: string) => hocuspocusSession({
      token: `e30.${btoa(JSON.stringify({ sub, sub_type: 'user' }))}.signature`,
    })
    const expired = Object.assign(new Error('expired'), { status: 401 })
    const request = vi.fn().mockResolvedValueOnce(grant('1')).mockRejectedValueOnce(expired)
      .mockResolvedValueOnce(grant(sub))
    const { vm, edit } = editor(request, true)
    await vm.connect()
    edit('private edit')
    const shown = vi.fn()
    const stop = watch(vm.draft, shown, { flush: 'sync' })
    await expect(vm.connect()).rejects.toBe(expired)
    stop()
    expect(shown).not.toHaveBeenCalled()
    expect(vm.readOnly.value).toBe(true)
    expect(vm.issue.value).toBe('reauthentication_required')
    await vi.waitFor(async () => expect(await storedTexts()).toEqual(['private edit']))
    expect(vm.draft.value).toBeNull()

    await vm.connect()
    expect(vm.issue.value).toBeNull()
    expect(vm.readOnly.value).toBe(false)
    expect(vm.doc.value.getText('t').toString()).toBe('')
    if (sub === '1') {
      await vi.waitFor(() => expect(inspectDraft(vm.draft.value!).text).toBe('private edit'))
    } else {
      await vi.waitFor(async () => expect(await storedTexts()).toEqual([]))
      expect(vm.draft.value).toBeNull()
    }
  })

  it('ignores a stale 401 after a newer grant', async () => {
    let reject!: (error: Error) => void
    const request = vi.fn().mockResolvedValueOnce(writable)
      .mockReturnValueOnce(new Promise((_, no) => { reject = no }))
      .mockResolvedValue(writable)
    const { vm, hubs, edit } = editor(request)
    await vm.connect()
    edit('still editing')
    hubs[0].end('token_expired')
    await vm.connect()
    reject(Object.assign(new Error('expired'), { status: 401 }))
    await flush()
    expect(vm.issue.value).toBeNull()
    expect(vm.readOnly.value).toBe(false)
    expect(vm.doc.value.getText('t').toString()).toBe('still editing')
  })

  it.each([403, 404])('ignores a stale %i but clears pending and stored edits on current denial', async (status) => {
    storage()
    let reject!: (error: Error) => void
    const denied = Object.assign(new Error('denied'), { status })
    const request = vi.fn().mockResolvedValueOnce(writable)
      .mockReturnValueOnce(new Promise((_, no) => { reject = no }))
      .mockResolvedValueOnce(incompatible).mockResolvedValueOnce(writable)
      .mockRejectedValueOnce(denied).mockResolvedValue(writable)
    const { vm, hubs, edit } = editor(request, true)
    await vm.connect()
    edit('review')
    hubs[0].end('token_expired')
    await expect(vm.connect()).rejects.toMatchObject({ code: 'unsupported_version' })
    await vm.connect()
    reject(denied)
    hubs[0].end('forbidden')
    await flush()
    expect(vm.readOnly.value).toBe(false)
    expect(vm.error.value).toBeNull()
    expect(inspectDraft(vm.draft.value!).text).toBe('review')
    await vi.waitFor(async () => expect(await storedTexts()).toEqual(['review']))
    edit('new text')
    await expect(vm.connect()).rejects.toBe(denied)
    expect(vm.readOnly.value).toBe(true)
    expect(vm.draft.value).toBeNull()
    await vi.waitFor(async () => expect(await storedTexts()).toEqual([]))
    await vm.connect()
    hubs[2].setConnected(true)
    expect(hubs[2].sent).toEqual([])
    expect(vm.doc.value.getText('t').toString()).toBe('')
  })

  it.each([
    { grant: 'read', session: hocuspocusSession({ mode: 'read' }) },
    { grant: 'a newer schema', session: hocuspocusSession({ schema_version: 2 }) },
  ])('detaches pending changes before rejoining with $grant and never replays them', async ({ session }) => {
    const request = vi.fn().mockResolvedValueOnce(writable).mockResolvedValueOnce(session).mockResolvedValue(writable)
    const { vm, hubs, edit } = editor(request)
    await vm.connect()
    edit('pending')
    hubs[0].end('connection_failed')
    await vm.connect()
    hubs[1].setConnected(true)
    expect(vm.readOnly.value).toBe(true)
    expect(hubs[1].sent).toEqual([])
    expect(vm.doc.value.getText('t').toString()).toBe('')
    expect(inspectDraft(vm.draft.value!).text).toBe('pending')
    // Even an editor mutating its read-only Y.Doc cannot enqueue a write for the next writer.
    edit('unexpected')
    expect(vm.evidence.value.localPendingCount).toBe(0)
    hubs[1].setConnected(false)
    hubs[1].setConnected(true)
    expect(hubs[1].sent).toEqual([])
    await vm.connect()
    hubs[2].setConnected(true)
    expect(vm.readOnly.value).toBe(false)
    expect(hubs[2].sent).toEqual([])
    expect(vm.doc.value.getText('t').toString()).toBe('')
    expect(inspectDraft(vm.draft.value!).text).toBe('pending')
    edit('new')
    expect(hubs[2].envelopes()).toMatchObject([{ t: 'u' }])
  })

  it('accepts the first edit when a viewer regains write access', async () => {
    const request = vi.fn().mockResolvedValueOnce(hocuspocusSession({ mode: 'read' })).mockResolvedValue(writable)
    const { vm, hubs, edit } = editor(request)
    await vm.connect()
    const stop = watch(vm.readOnly, locked => { if (!locked) edit('first') }, { flush: 'sync' })
    try {
      await vm.connect()
      hubs[1].setConnected(true)
      expect(hubs[1].envelopes()).toMatchObject([{ t: 'u' }])
    } finally {
      stop()
    }
  })

  it('discards revoked writes even when the automatic renewal grants the same generation', async () => {
    const { vm, hubs, edit } = editor(vi.fn().mockResolvedValue(writable))
    await vm.connect()
    edit('revoked')
    hubs[0].end('forbidden')
    await flush()
    hubs[1].setConnected(true)
    expect(hubs[1].sent).toEqual([])
    expect(vm.doc.value.getText('t').toString()).toBe('')
    expect(vm.draft.value).toBeNull()
  })

  it('reads legacy generation keys and deletes only the selected branch', async () => {
    storage()
    const old = editor(vi.fn().mockResolvedValueOnce(writable).mockResolvedValue(incompatible))
    await old.vm.connect()
    old.edit('legacy')
    old.hubs[0].end('token_expired')
    await flush()
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('vaulter-collaboration-drafts', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('drafts')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction('drafts', 'readwrite')
        tx.objectStore('drafts').add(old.vm.draft.value, [JSON.stringify(scope.tenant), scope.actor, '42', 0])
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        db.close()
      }
    })
    const { vm, hubs, edit } = editor(vi.fn().mockResolvedValueOnce(writable).mockResolvedValue(incompatible), true)
    await vm.connect()
    await vi.waitFor(() => expect(vm.draft.value).toEqual(old.vm.draft.value))
    edit('current')
    hubs[0].end('token_expired')
    await flush()
    expect(inspectDraft(vm.draft.value!).text).toBe('legacy')
    await vm.discardDraft()
    expect(inspectDraft(vm.draft.value!).text).toBe('current')
    expect(await storedTexts()).toEqual(['current'])
  })

  it.each([false, true])('preserves both branches for individual review in one generation (IndexedDB %s)', async (stored) => {
    if (stored) storage()
    const request = vi.fn().mockResolvedValueOnce(writable).mockResolvedValueOnce(incompatible)
      .mockResolvedValueOnce(writable).mockResolvedValueOnce(incompatible).mockResolvedValue(writable)
    const { vm, hubs, edit } = editor(request, stored)
    for (const [index, text] of ['first', 'second'].entries()) {
      await vm.connect()
      edit(text)
      hubs[index].end('token_expired')
      await flush()
      expect(vm.error.value).toMatchObject({ code: 'unsupported_version' })
      expect(inspectDraft(vm.draft.value!).text).toBe('first')
    }
    let review = vm
    if (stored) {
      await vi.waitFor(async () => expect(await storedTexts()).toEqual(['first', 'second']))
      vm.dispose()
      review = editor(request, true).vm
      await review.connect()
      await vi.waitFor(() => expect(review.draft.value).not.toBeNull())
      expect(inspectDraft(review.draft.value!).text).toBe('first')
    }
    await review.discardDraft()
    expect(inspectDraft(review.draft.value!).text).toBe('second')
    if (stored) expect(await storedTexts()).toEqual(['second'])
    await review.discardDraft()
    expect(review.draft.value).toBeNull()
    if (stored) expect(await storedTexts()).toEqual([])
  })
})

describe('Live role changes', () => {
  it('detaches an optimistic branch on Edit loss and hides it on View loss', async () => {
    const { vm, hubs, edit } = editor(vi.fn().mockResolvedValueOnce(writable).mockResolvedValue(hocuspocusSession({ mode: 'read' })))
    await vm.connect()
    hubs[0].setConnected(true)
    edit('unaccepted')
    hubs[0].say({ t: 'access', mode: 'read', reason: 'edit_revoked' })
    expect(vm.readOnly.value).toBe(true)
    await flush()
    hubs[1].setConnected(true)
    expect(hubs[1].sent).toEqual([])
    expect(inspectDraft(vm.draft.value!).text).toBe('unaccepted')
    expect(vm.doc.value.getText('t').toString()).toBe('')
    hubs[1].end('document_gone')
    expect(vm.draft.value).toBeNull()
    expect(vm.connected.value).toBe(false)
    expect(vm.readOnly.value).toBe(true)
  })

  it('preserves pending edits when append is denied before the role control frame', async () => {
    storage()
    const { vm, hubs, edit } = editor(vi.fn().mockResolvedValueOnce(writable).mockResolvedValue({ ...writable, mode: 'read' }), true)
    await vm.connect()
    hubs[0].setConnected(true)
    edit('pending at downgrade')
    const end = sessionEnd(4403, 'edit_revoked')
    expect(end).toBe('write_revoked')
    hubs[0].end(end!)
    await flush()
    hubs[1].setConnected(true)
    await vi.waitFor(async () => expect(await storedTexts()).toEqual(['pending at downgrade']))
    expect(vm.readOnly.value).toBe(true)
    expect(hubs[1].sent).toEqual([])
    expect(vm.doc.value.getText('t').toString()).toBe('')
    expect(inspectDraft(vm.draft.value!).text).toBe('pending at downgrade')
  })

  it('keeps a clean reader subscribed and rejects further local sends', async () => {
    const { vm, hubs, edit } = editor(vi.fn().mockResolvedValue(writable))
    await vm.connect()
    hubs[0].setConnected(true)
    hubs[0].say({ t: 'access', mode: 'read', reason: 'edit_revoked' })
    edit('ignored')
    expect(vm.connected.value).toBe(true)
    expect(vm.readOnly.value).toBe(true)
    expect(hubs[0].sent).toEqual([])
  })
})

describe('Pending edits across page reloads', () => {
  it('recovers the offline text without a restore notification and never replays it to the new generation', async () => {
    storage()
    const first = editor(vi.fn().mockResolvedValue(writable), true)
    await first.vm.connect()
    first.hubs[0].setConnected(true)
    first.hubs[0].setConnected(false)
    first.edit('offline')
    await vi.waitFor(async () => expect(await storedTexts()).toEqual(['offline']))
    first.edit('still ')
    await vi.waitFor(async () => expect(await storedTexts()).toEqual(['still offline']))
    first.vm.dispose()

    const after = editor(vi.fn().mockResolvedValue(hocuspocusSession({ generation: 1, options: { room: 'vaulter.documents.7.42.1', drive_id: '7' } })), true)
    await after.vm.connect()
    after.hubs[0].setConnected(true)
    await vi.waitFor(() => expect(after.vm.draft.value?.generation).toBe(0))
    expect(inspectDraft(after.vm.draft.value!).text).toBe('still offline')
    expect(after.vm.doc.value.getText('t').toString()).toBe('')
    expect(after.hubs[0].envelopes().filter(m => m.t === 'u')).toEqual([])
    expect(after.vm.evidence.value).toMatchObject({ connected: true, localPendingCount: 0, lastReceipt: null })
  })

  it('skips the live snapshot on reconnect and removes just that row on ACK', async () => {
    storage()
    const { vm, hubs, edit } = editor(vi.fn().mockResolvedValue(writable), true)
    await vm.connect()
    edit('pending')
    await vi.waitFor(async () => expect(await storedTexts()).toEqual(['pending']))
    await vm.connect()
    hubs[1].setConnected(true)
    const update = hubs[1].envelopes().find(m => m.t === 'u')!
    hubs[1].say({ t: 'ack', g: 0, id: update.id, seq: 7 })
    await vi.waitFor(async () => expect(await storedTexts()).toEqual([]))
    expect(vm.draft.value).toBeNull()
    expect(vm.evidence.value).toMatchObject({ localPendingCount: 0, lastReceipt: { seq: 7 } })
  })
})
