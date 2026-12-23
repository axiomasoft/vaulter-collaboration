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

it('hides draft actions and comparison when decision is blocked', () => {
  const draft = { generation: 4, bytes: 10, updatedAt: null, envelopes: [], stateBase64: 'AQ==' }
  const host = {
    readCurrentText: vi.fn(),
    chooseFolder: vi.fn(),
    saveCopy: vi.fn(),
  }
  const root = document.createElement('div')
  const app = createApp(() => h(CollaborationRecoveryPanel, {
    canView: true,
    draft,
    host,
    decision: 'blocked',
    reason: 'access_denied',
  }))
  app.mount(root)
  try {
    expect(root.querySelector('button')).toBeNull()
    expect(root.textContent).not.toContain('Separate local draft')
  } finally { app.unmount() }
})

it.each([
  ['en', 'The comparison may omit text'],
  ['ru', 'Сравнение может не содержать часть текста'],
] as const)('flags a damaged snapshot while still showing recoverable pending edits in %s', async (locale, warning) => {
  const doc = new Doc()
  doc.getText('t').insert(0, 'recoverable tail')
  const envelopes = [JSON.stringify({ b: toBase64(encodeStateAsUpdate(doc)) })]
  doc.destroy()
  const draft = { generation: 1, bytes: 42, updatedAt: null, envelopes, stateBase64: 'AQ==' }
  const host = {
    readCurrentText: vi.fn().mockResolvedValue('current'),
    chooseFolder: vi.fn(),
    saveCopy: vi.fn(),
  }
  const root = document.createElement('div')
  const app = createApp(() => h(CollaborationRecoveryPanel, { canView: true, draft, host, locale }))
  app.mount(root)
  try {
    root.querySelector('button')!.click()
    await flush()
    expect(root.textContent).toContain('recoverable tail')
    expect(root.textContent).toContain(warning)
    expect(host.saveCopy).not.toHaveBeenCalled()
  } finally { app.unmount() }
})

it('hides draft actions and comparison when decision is blocked', () => {
  const draft = { generation: 4, bytes: 10, updatedAt: null, envelopes: [], stateBase64: 'AQ==' }
  const host = {
    readCurrentText: vi.fn(),
    chooseFolder: vi.fn(),
    saveCopy: vi.fn(),
  }
  const root = document.createElement('div')
  const app = createApp(() => h(CollaborationRecoveryPanel, {
    canView: true,
    draft,
    host,
    decision: 'blocked',
    reason: 'access_denied',
  }))
  app.mount(root)
  try {
    expect(root.querySelector('button')).toBeNull()
    expect(root.textContent).not.toContain('Separate local draft')
  } finally { app.unmount() }
})
