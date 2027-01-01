import { afterEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { watch } from 'vue'
import { Doc as YDoc, XmlElement, XmlFragment, XmlText, encodeStateAsUpdate } from 'yjs'
import {
  computeDurableThrough,
  createCollaborationAdapter,
  createIndexedDbDraftStore,
  deriveDurabilityEvidence,
  extractDraftText,
  inspectDraft,
  materializeDraftDoc,
  useCollaboration,
} from '../src'
import { clientFor, fakeProvider, flush, hocuspocusSession } from './support/fakes'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('4-stage durability evidence & envelope receipts', () => {
  it('derives all stages purely without conflating peer visibility with backend durability', () => {
    const base = {
      synced: false,
      pending: 0,
      acknowledged: false,
      failed: false,
      draftBytes: 0,
      hubMode: 'buffered' as const,
      profile: 'standard' as const,
      stopReason: null,
      localClock: 0,
      syncedPeerClock: 0,
      ackedClock: 0,
      checkpointedClock: 0,
      peerSeenCount: 0,
      lastSyncedAt: null,
      lastPersistedAt: null,
      lastCheckpointedAt: null,
      lastCheckpointedRevisionId: null,
      lastReceipt: null,
    }

    expect(deriveDurabilityEvidence(base).stage).toBe('idle')
    expect(deriveDurabilityEvidence({ ...base, synced: true, lastSyncedAt: '2026-01-01T00:00:00Z' }).stage).toBe('synced_to_peers')
    expect(deriveDurabilityEvidence({ ...base, synced: true, pending: 1, localClock: 1 }).stage).toBe('local_draft')
    expect(deriveDurabilityEvidence({ ...base, synced: true, pending: 1, localClock: 1, syncedPeerClock: 1 }).stage).toBe('synced_to_peers')
    expect(deriveDurabilityEvidence({ ...base, hubMode: 'durable', synced: true, pending: 1, localClock: 1, syncedPeerClock: 1 }).stage).toBe('local_draft')
    expect(deriveDurabilityEvidence({ ...base, synced: true, acknowledged: true, localClock: 1, ackedClock: 1 }).stage).toBe('persisted')
    expect(deriveDurabilityEvidence({
      ...base,
      synced: true,
      acknowledged: true,
      localClock: 1,
      ackedClock: 1,
      checkpointedClock: 1,
      lastCheckpointedAt: '2026-01-01T00:01:00Z',
      lastCheckpointedRevisionId: 'rev-1',
    }).stage).toBe('checkpointed_revision')
    expect(deriveDurabilityEvidence({ ...base, failed: true }).stage).toBe('error')
  })

  it.each(['absent', 'late', 'standard before', 'standard after', 'synchronous'] as const)(
    'requires a digest from strict binding even when status is %s', async (order) => {
      const hub = fakeProvider()
      const descriptor = hocuspocusSession()
      const session = { ...descriptor, options: { ...descriptor.options, writer_binding: true } }
      const vm = useCollaboration('42', {
        client: clientFor(vi.fn().mockResolvedValue(session)),
        providers: { createHocuspocusProvider: () => hub.handle },
      })
      const standard = { t: 'status', writes: 'open', mode: 'buffered', profile: 'standard' }
      const edit = () => vm.doc.value.getText('t').insert(0, 'pending')
      const stop = watch(vm.readOnly, (locked) => {
        if (!locked && order === 'synchronous') edit()
      }, { flush: 'sync' })
      try {
        await vm.connect()
        if (order === 'standard before') hub.say(standard)
        if (order === 'synchronous') {
          const send = hub.handle.sendStateless!
          hub.handle.sendStateless = (payload) => {
            send(payload)
            hub.say({ t: 'ack', g: 0, id: JSON.parse(payload).id, seq: 2 })
          }
          hub.setConnected(true)
        }
        hub.say({ t: 'binding', profile: 'strict', client_id: 0x80000001 })
        if (order === 'standard after') hub.say(standard)
        if (order !== 'synchronous') {
          hub.setConnected(true)
          edit()
        }
        const first = hub.envelopes()[0]
        const ack = { t: 'ack', g: 0, id: first.id, seq: 2 }
        hub.say(ack)
        if (order === 'late') hub.say({ ...standard, profile: 'strict' })
        expect(vm.status.value).toBe('pending')
        expect(vm.evidence.value).toMatchObject({
          profile: 'strict', lastReceipt: null, lastPersistedAt: null, localPendingCount: 1,
        })
        hub.say({ ...ack, h: first.h })
        expect(vm.status.value).toBe('saved')
      } finally {
        stop()
        vm.dispose()
      }
    },
  )

  it('ignores binding frames from a retired connection when the new writer negotiated standard', async () => {
    const [old, current] = [fakeProvider(), fakeProvider()]
    const descriptor = hocuspocusSession()
    const session = { ...descriptor, options: { ...descriptor.options, writer_binding: true } }
    const vm = useCollaboration('42', {
      client: clientFor(vi.fn().mockResolvedValue(session)),
      providers: { createHocuspocusProvider: vi.fn().mockReturnValueOnce(old.handle).mockReturnValue(current.handle) },
    })
    try {
      await vm.connect()
      vm.disconnect()
      await vm.connect()
      current.say({ t: 'binding', profile: 'standard', client_id: null })
      current.say({ t: 'status', writes: 'open', mode: 'durable', profile: 'standard' })
      current.setConnected(true)
      old.say({ t: 'binding', profile: 'strict', client_id: 0x80000001 })
      vm.doc.value.getText('t').insert(0, 'standard')
      current.say({ t: 'ack', g: 0, id: current.envelopes()[0].id, seq: 2 })
      expect(vm.evidence.value.profile).toBe('standard')
      expect(vm.status.value).toBe('saved')
    } finally {
      vm.dispose()
    }
  })

  it('only credits a receipt for the pending bytes, generation and valid log position', async () => {
    const hub = fakeProvider()
    const descriptor = hocuspocusSession()
    const session = { ...descriptor, options: { ...descriptor.options, writer_binding: true } }
    const vm = useCollaboration('42', {
      client: clientFor(vi.fn().mockResolvedValue(session)),
      providers: { createHocuspocusProvider: () => hub.handle },
    })
    try {
      await vm.connect()
      hub.say({ t: 'binding', profile: 'strict', client_id: 0x80000001 })
      hub.say({ t: 'status', writes: 'open', mode: 'durable', profile: 'strict' })
      hub.setConnected(true)
      vm.doc.value.getText('t').insert(0, 'pending')
      const first = hub.envelopes()[0]
      const ack = { t: 'ack', g: 0, id: first.id, h: first.h, seq: 2 }
      for (const mismatch of [
        { id: 'unknown' }, { g: 1 }, { g: '0' }, { g: undefined },
        { h: '0'.repeat(64) }, { h: undefined }, { seq: 0 }, { seq: 1.5 }, { seq: undefined },
      ]) {
        hub.say({ ...ack, ...mismatch })
        expect(vm.status.value).toBe('pending')
        expect(vm.evidence.value.lastPersistedAt).toBeNull()
        expect(vm.evidence.value.lastReceipt).toBeNull()
      }
      hub.setConnected(false)
      hub.say({ t: 'binding', profile: 'strict', client_id: 0x80000001 })
      hub.setConnected(true)
      expect(hub.envelopes()).toEqual([first, first])
      hub.say(ack)
      expect(vm.status.value).toBe('saved')
      const evidence = vm.evidence.value
      hub.say({ ...ack, seq: 99 })
      expect(vm.evidence.value.lastReceipt).toBe(evidence.lastReceipt)
      expect(vm.evidence.value.lastPersistedAt).toBe(evidence.lastPersistedAt)
    } finally {
      vm.dispose()
    }
  })

  it('tracks seen -> ack -> checkpoint revision_id across live useCollaboration session', async () => {
    const hub = fakeProvider()
    const vm = useCollaboration('42', {
      client: clientFor(vi.fn().mockResolvedValue(hocuspocusSession())),
      providers: { createHocuspocusProvider: () => hub.handle },
    })

    await vm.connect()
    hub.setConnected(true)
    hub.say({ t: 'status', mode: 'buffered', profile: 'standard', writes: 'open' })
    expect(vm.evidence.value.stage).toBe('synced_to_peers')
    expect(vm.evidence.value.hubMode).toBe('buffered')

    vm.doc.value.getText('t').insert(0, 'hello')
    expect(vm.evidence.value.stage).toBe('local_draft')
    expect(vm.evidence.value.localPendingCount).toBe(1)

    hub.say({ t: 'seen', g: 0, sv: 'AAE=', from: '2' })
    expect(vm.evidence.value.stage).toBe('synced_to_peers')
    expect(vm.evidence.value.peerSeenCount).toBe(1)

    const env = hub.envelopes()[0]
    hub.say({ t: 'ack', id: env.id, seq: 9, g: 0, h: env.h })
    expect(vm.status.value).toBe('saved')
    expect(vm.evidence.value.stage).toBe('persisted')
    expect(vm.evidence.value.lastReceipt).toMatchObject({ id: env.id, seq: 9, generation: 0, sha256: env.h })

    hub.say({ t: 'checkpoint', g: 0, seq: 9, checkpoint_version: 2, revision_id: 'rev-42' })
    expect(vm.evidence.value.stage).toBe('checkpointed_revision')
    expect(vm.evidence.value.lastCheckpointedRevisionId).toBe('rev-42')

    vm.dispose()
  })
})

describe('retired draft recovery, IndexedDB resilience, and revocation cleanup', () => {
  it('captures stateBase64 before destroying old doc so extractDraftText reads rich-text XmlFragment + pending tails', async () => {
    const first = fakeProvider()
    const second = fakeProvider()
    const provider = vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(second.handle)
    const token = vi.fn()
      .mockResolvedValueOnce(hocuspocusSession())
      .mockResolvedValueOnce(hocuspocusSession({ generation: 1, options: { room: 'vaulter.documents.7.42.1', drive_id: '7' } }))

    const vm = useCollaboration('42', {
      client: clientFor(token),
      providers: { createHocuspocusProvider: provider },
    })

    await vm.connect()
    first.setConnected(true)

    const root = vm.doc.value.getXmlFragment('default')
    const p1 = new XmlElement('paragraph')
    p1.insert(0, [new XmlText('Synced intro')])
    root.insert(0, [p1])
    first.say({ t: 'ack', id: first.envelopes()[0].id, seq: 1, g: 0 })

    const p2 = new XmlElement('paragraph')
    p2.insert(0, [new XmlText('Unsaved recovery paragraph')])
    root.insert(1, [p2])

    first.end('epoch_changed')
    await flush()

    const draft = vm.draft.value
    expect(draft).not.toBeNull()
    expect(draft?.stateBase64).toBeTypeOf('string')
    expect(draft?.pendingCount).toBe(1)
    expect(extractDraftText(draft!)).toBe('Synced intro\nUnsaved recovery paragraph')
    expect(inspectDraft(draft!)).toMatchObject({
      generation: 0,
      pendingCount: 1,
      text: 'Synced intro\nUnsaved recovery paragraph',
    })

    const detached = materializeDraftDoc(draft!)
    expect(detached).not.toBe(vm.doc.value)
    detached.destroy()

    // Ensure XmlFragment extraction also tolerates standalone Y.Doc snapshots with XmlFragment roots.
    const raw = new YDoc()
    const frag = raw.get('default', XmlFragment)
    const el = new XmlElement('paragraph')
    el.insert(0, [new XmlText('Fallback check')])
    frag.insert(0, [el])
    const snap = Buffer.from(encodeStateAsUpdate(raw)).toString('base64')
    raw.destroy()
    expect(extractDraftText({ generation: 0, envelopes: [], bytes: 10, updatedAt: null, stateBase64: snap })).toBe('Fallback check')

    await vm.discardDraft()
    expect(vm.draft.value).toBeNull()
    vm.dispose()
  })

  it('hides a persisted draft on 401 until reauthentication, clears it on 403 and isolates IDB errors', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('IDBKeyRange', IDBKeyRange)

    function readStored(): Promise<unknown[]> {
      return new Promise((resolve, reject) => {
        const connection = indexedDB.open('vaulter-collaboration-drafts')
        connection.onerror = () => reject(connection.error)
        connection.onsuccess = () => {
          const db = connection.result
          const rows = db.transaction('drafts').objectStore('drafts').getAll()
          rows.onsuccess = () => resolve(rows.result)
          rows.onerror = () => reject(rows.error)
          db.close()
        }
      })
    }

    const first = fakeProvider()
    const second = fakeProvider()
    const token1 = vi.fn()
      .mockResolvedValueOnce(hocuspocusSession())
      .mockResolvedValueOnce(hocuspocusSession({ generation: 1, options: { room: 'vaulter.documents.7.42.1', drive_id: '7' } }))

    const vm1 = useCollaboration('42', {
      client: clientFor(token1),
      draftPersistence: { tenant: 't1', actor: 'user:1' },
      providers: { createHocuspocusProvider: vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(second.handle) },
    })
    await vm1.connect()
    expect(vm1.draftPersistence.value).toBe('indexeddb')
    vm1.doc.value.getText('t').insert(0, 'secret draft')
    first.end('epoch_changed')
    await flush()
    await vi.waitFor(async () => expect(await readStored()).toHaveLength(1))
    vm1.dispose()

    const expired = Object.assign(new Error('expired'), { status: 401 })
    const reload = useCollaboration('42', {
      client: clientFor(vi.fn().mockRejectedValueOnce(expired).mockResolvedValue(hocuspocusSession())),
      draftPersistence: { tenant: 't1', actor: 'user:1' },
      providers: { createHocuspocusProvider: () => fakeProvider().handle },
    })
    await expect(reload.connect()).rejects.toBe(expired)
    expect(reload.draft.value).toBeNull()
    expect(await readStored()).toHaveLength(1)
    await reload.connect()
    await vi.waitFor(() => expect(extractDraftText(reload.draft.value!)).toBe('secret draft'))
    reload.dispose()

    // Reload after permission revocation: connect() fails with 403 -> clears IndexedDB draft.
    const forbidden = Object.assign(new Error('Forbidden'), { status: 403 })
    const vm2 = useCollaboration('42', {
      client: clientFor(vi.fn().mockRejectedValue(forbidden)),
      draftPersistence: { tenant: 't1', actor: 'user:1' },
      providers: { createHocuspocusProvider: () => fakeProvider().handle },
    })
    await expect(vm2.connect()).rejects.toBe(forbidden)
    await vi.waitFor(async () => expect(await readStored()).toEqual([]))
    vm2.dispose()

    // IndexedDB outage turns draftPersistence to 'unavailable' without clobbering session error.
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new Error('IDB disabled')
      },
    })
    const vm3 = useCollaboration('42', {
      client: clientFor(vi.fn().mockResolvedValue(hocuspocusSession())),
      draftPersistence: { tenant: 't1', actor: 'user:1' },
      providers: { createHocuspocusProvider: () => fakeProvider().handle },
    })
    await vm3.connect()
    await flush()
    expect(vm3.draftPersistence.value).toBe('unavailable')
    expect(vm3.error.value).toBeNull()
    vm3.dispose()
  })

  it('exposes evidence, draftPersistence, and discardDraft on createCollaborationAdapter handle', async () => {
    const hub = fakeProvider()
    const adapter = createCollaborationAdapter({ providers: { createHocuspocusProvider: () => hub.handle } })
    const handle = await adapter.open('42', { client: clientFor(vi.fn().mockResolvedValue(hocuspocusSession())) })

    expect(handle.evidence.value.stage).toBe('idle')
    expect(handle.draftPersistence.value).toBe(false)
    expect(handle.draftPersistenceMode.value).toBe('memory')
    await handle.discardDraft()
    handle.end()
  })

  it('keeps two tab branches isolated and verifies generation, id and digest in DraftStore', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('IDBKeyRange', IDBKeyRange)

    const store = createIndexedDbDraftStore('co02-draft-store-test')
    const scope = { authority: 'https://app.example', workspace: 't1', actor: 'user:1', resource: 'doc-42' }
    const branchA = { ...scope, generation: 2, branchId: 'tab-a' }
    const branchB = { ...scope, generation: 2, branchId: 'tab-b' }
    const digestA = 'a'.repeat(64)
    const digestB = 'b'.repeat(64)

    const r1 = await store.appendPending(branchA, {
      seq: 1,
      id: '11111111-1111-4111-8111-111111111111',
      generation: 2,
      digest: digestA,
      raw: JSON.stringify({ t: 'u', v: 2, g: 2, id: '11111111-1111-4111-8111-111111111111', h: digestA, b: 'AQ==' }),
      bytes: 1,
    })
    expect(r1).toMatchObject({ durableThrough: 1, pendingCount: 1, pendingBytes: 1 })

    await store.appendPending(branchB, {
      seq: 1,
      id: '22222222-2222-4222-8222-222222222222',
      generation: 2,
      digest: digestB,
      raw: JSON.stringify({ t: 'u', v: 2, g: 2, id: '22222222-2222-4222-8222-222222222222', h: digestB, b: 'Ag==' }),
      bytes: 1,
    })

    // Wrong generation and wrong digest must NOT remove branchA's pending record.
    expect(await store.markAcknowledged(branchA, {
      id: '11111111-1111-4111-8111-111111111111',
      generation: 1,
      digest: digestA,
    })).toMatchObject({ pendingCount: 1 })
    expect(await store.markAcknowledged(branchA, {
      id: '11111111-1111-4111-8111-111111111111',
      generation: 2,
      digest: 'c'.repeat(64),
    })).toMatchObject({ pendingCount: 1 })

    // Exact match removes only branchA; branchB remains intact.
    expect(await store.markAcknowledged(branchA, {
      id: '11111111-1111-4111-8111-111111111111',
      generation: 2,
      digest: digestA,
    })).toMatchObject({ pendingCount: 0, pendingBytes: 0 })

    const remaining = await store.loadBranches(scope)
    expect(remaining).toHaveLength(1)
    expect(remaining[0].branchId).toBe('tab-b')
    expect(computeDurableThrough(new Set([1, 2, 3, 4, 5, 6, 8]), 8)).toBe(6)
    expect(computeDurableThrough(new Set([1, 2, 3, 4, 5, 6, 7, 8]), 8)).toBe(8)
  })
})
