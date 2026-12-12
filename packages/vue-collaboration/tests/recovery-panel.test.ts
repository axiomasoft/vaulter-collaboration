// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { Doc, encodeStateAsUpdate } from 'yjs'
import { CollaborationRecoveryPanel, toBase64 } from '../src'
import { flush } from './support/fakes'

it('warns before closing, compares plain text, saves a copy only after selection and cancels on View loss', async () => {
  const doc = new Doc()
  doc.getText('t').insert(0, '<b>offline</b>')
  const draft = { generation: 0, bytes: 42, updatedAt: null, envelopes: [], stateBase64: toBase64(encodeStateAsUpdate(doc)) }
  doc.destroy()
  const canView = ref(true)
  let choose!: (folder: string) => void
  const host = {
    readCurrentText: vi.fn().mockResolvedValue('new revision'),
    chooseFolder: vi.fn().mockResolvedValueOnce('folder').mockImplementation(() => new Promise(resolve => { choose = resolve })),
    saveCopy: vi.fn().mockResolvedValue(undefined),
  }
  const root = document.createElement('div')
  const app = createApp(() => h(CollaborationRecoveryPanel, { canView: canView.value, draft, host }))
  app.mount(root)
  try {
    expect(root.querySelector('[role=status]')?.textContent).toContain('Keep this page open')
    const [compare, copy] = root.querySelectorAll('button')
    compare.click()
    await flush()
    expect(root.textContent).toContain('<b>offline</b>')
    expect(root.textContent).toContain('new revision')
    expect(root.querySelector('b')).toBeNull()
    expect(host.saveCopy).not.toHaveBeenCalled()
    copy.click()
    await flush()
    expect(host.saveCopy).toHaveBeenCalledWith(expect.objectContaining({ draft, folder: 'folder' }))
    copy.click()
    canView.value = false
    await nextTick()
    choose('other')
    await flush()
    expect(host.saveCopy).toHaveBeenCalledTimes(1)
    expect(root.textContent).not.toContain('offline')
    expect(root.querySelector('button')).toBeNull()
  } finally { app.unmount() }
})
