import { describe, expect, it, vi } from 'vitest'
import { Server } from '@hocuspocus/server'
import { createCollaborationAdapter, inspectDraft, useCollaboration } from '../src'
import { clientFor, fakeProvider, flush, hocuspocusSession } from './support/fakes'
import matrix from '../../collaboration/tests/Fixtures/office-protocol.json'

const descriptor = hocuspocusSession({
  ...matrix.session,
  options: { room: 'vaulter.documents.7.42.1', drive_id: '7' },
})

describe('Office protocol compatibility', () => {
  it.each(matrix.profiles)('opens $name and reports saving mode separately from profile', async (row) => {
    const session = { ...descriptor, options: { ...descriptor.options, writer_binding: row.phpStrict } }
    const hub = fakeProvider()
    const factory = vi.fn(() => hub.handle)
    const adapter = createCollaborationAdapter({ providers: { createHocuspocusProvider: factory } })
    const handle = await adapter.open('42', { client: clientFor(vi.fn().mockResolvedValue(session)) })
    try {
      hub.setConnected(true)
      if (row.phpStrict) {
        expect(handle.readOnly.value).toBe(true)
        hub.say({ t: 'binding', profile: row.profile, client_id: row.profile === 'strict' ? 0x80000001 : null })
      }
      hub.say({ t: 'status', writes: 'open', mode: row.mode, profile: row.profile })
      expect(handle.readOnly.value).toBe(false)
      expect(handle.connected?.value).toBe(true)
      expect(handle.evidence.value).toMatchObject({ hubMode: row.mode, profile: row.profile })
      expect(hub.sent).toEqual([])
    } finally {
      handle.end()
    }
  })

  it.each(matrix.incompatible)('rejects $code before connecting and supplies recovery advice', async ({ wire, code }) => {
    const factory = vi.fn()
    const adapter = createCollaborationAdapter({ providers: { createHocuspocusProvider: factory } })
    const client = clientFor(vi.fn().mockResolvedValue({ ...descriptor, ...wire }))
    await expect(adapter.open('42', { client })).rejects.toMatchObject({
      code, recovery: { en: expect.stringMatching(/draft/i), ru: expect.stringMatching(/черновик/i) },
    })
    expect(factory).not.toHaveBeenCalled()
  })

  it('explains why a pre-binding Hub cannot serve a session requiring binding', async () => {
    const hub = fakeProvider()
    const session = { ...descriptor, options: { ...descriptor.options, writer_binding: true } }
    const vm = useCollaboration('42', {
      client: clientFor(vi.fn().mockResolvedValue(session)),
      providers: { createHocuspocusProvider: () => hub.handle },
    })
    try {
      await vm.connect()
      hub.setConnected(true)
      hub.say({ t: 'status', writes: 'open', mode: 'buffered' })
      expect(vm.error.value).toMatchObject({ code: 'strict_binding_required' })
      expect(vm.status.value).toBe('error')
      expect(vm.readOnly.value).toBe(true)
      expect(hub.destroy).toHaveBeenCalledOnce()
    } finally {
      vm.dispose()
    }
  })

  it('stops an unbound write session when an existing generation still requires strict binding', async () => {
    const hub = fakeProvider()
    const vm = useCollaboration('42', {
      client: clientFor(vi.fn().mockResolvedValue(descriptor)),
      providers: { createHocuspocusProvider: () => hub.handle },
    })
    try {
      await vm.connect()
      vm.doc.value.getText('t').insert(0, 'pending')
      hub.say({ t: 'status', writes: 'open', mode: 'durable', profile: 'strict' })
      expect(vm.error.value).toMatchObject({ code: 'strict_binding_required' })
      expect(vm.readOnly.value).toBe(true)
      expect(inspectDraft(vm.draft.value!).text).toBe('pending')
      expect(hub.sent).toEqual([])
      expect(hub.destroy).toHaveBeenCalledOnce()
    } finally {
      vm.dispose()
    }
  })

  it('keeps unsent edits visible for review after incompatible renewal and blocks writes', async () => {
    const hub = fakeProvider()
    const retry = fakeProvider()
    const request = vi.fn().mockResolvedValueOnce(descriptor)
      .mockResolvedValueOnce({ ...descriptor, version: 'yjs/1' }).mockResolvedValue(descriptor)
    const onEpochChanged = vi.fn()
    const vm = useCollaboration('42', {
      client: clientFor(request), onEpochChanged,
      providers: { createHocuspocusProvider: vi.fn().mockReturnValueOnce(hub.handle).mockReturnValue(retry.handle) },
    })
    try {
      await vm.connect()
      vm.doc.value.getText('t').insert(0, 'local note')
      hub.end('token_expired')
      await flush()
      expect(vm.readOnly.value).toBe(true)
      expect(vm.status.value).toBe('error')
      expect(vm.error.value).toMatchObject({ code: 'unsupported_version' })
      expect(inspectDraft(vm.draft.value!)).toMatchObject({ text: 'local note', generation: 1, pendingCount: 1 })
      expect(hub.sent).toEqual([])
      await vm.connect()
      retry.setConnected(true)
      await flush()
      expect(vm.readOnly.value).toBe(false)
      expect(vm.doc.value.getText('t').toString()).toBe('')
      expect(inspectDraft(vm.draft.value!).text).toBe('local note')
      expect(retry.envelopes().filter(message => message.t === 'u')).toEqual([])
      expect(onEpochChanged).not.toHaveBeenCalled()
    } finally {
      vm.dispose()
    }
  })

  it('keeps the original queue on transient network failure in the same generation', async () => {
    const hub = fakeProvider()
    const retry = fakeProvider()
    const vm = useCollaboration('42', {
      client: clientFor(vi.fn().mockResolvedValue(descriptor)),
      providers: { createHocuspocusProvider: vi.fn().mockReturnValueOnce(hub.handle).mockReturnValue(retry.handle) },
    })
    try {
      await vm.connect()
      hub.setConnected(true)
      vm.doc.value.getText('t').insert(0, 'pending')
      await flush()
      const initial = hub.envelopes().find(message => message.t === 'u')
      expect(initial).toBeDefined()
      hub.end('connection_failed')
      expect(vm.readOnly.value).toBe(true)
      expect(vm.draft.value).toBeNull()
      await vm.connect()
      retry.setConnected(true)
      await flush()
      expect(retry.envelopes()).toContainEqual(initial)
    } finally {
      vm.dispose()
    }
  })

  it.each(matrix.refusals)('surfaces $code from a real provider without a retry loop', async ({ code }) => {
    const server = new Server({
      address: '127.0.0.1', port: 0, quiet: true, stopOnSignals: false,
      async onAuthenticate() { throw Object.assign(new Error('rejected'), { reason: code }) },
    })
    await server.listen()
    const endpoint = `ws://127.0.0.1:${server.address.port}`
    const request = vi.fn().mockResolvedValue({ ...descriptor, endpoint })
    const vm = useCollaboration('42', { client: clientFor(request) })
    try {
      await vm.connect()
      await vi.waitFor(() => expect(vm.error.value).toMatchObject({ code }), { timeout: 2000 })
      expect(vm.status.value).toBe('error')
      expect(vm.readOnly.value).toBe(true)
      expect(vm.handle.value).toBeNull()
      expect(request).toHaveBeenCalledOnce()
    } finally {
      vm.dispose()
      await server.destroy()
    }
  })
})
