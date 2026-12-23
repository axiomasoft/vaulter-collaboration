import {
  applyUpdate,
  Doc as YDoc,
  Text as YText,
  XmlElement,
  XmlFragment,
  XmlText,
} from 'yjs'
import type { CollaborationDraftSnapshot } from '@vaulter/vue'
import { fromBase64 } from './envelope'

export interface CollaborationDraft extends CollaborationDraftSnapshot {
  readonly generation: number
  readonly envelopes: readonly string[]
  readonly bytes: number
  readonly updatedAt: string | null
  readonly stateBase64?: string
  readonly capturedAt?: string
  readonly pendingCount?: number
  readonly localStep?: number
  readonly durableThrough?: number
  readonly branchId?: string
}

export interface CollaborationDraftPreview {
  readonly generation: number
  readonly capturedAt: string | null
  readonly pendingCount: number
  readonly bytes: number
  readonly text: string
  /** The saved state is missing, damaged or contains an unreadable envelope. */
  readonly partial?: boolean
}

const ORIGIN = { source: 'vaulter-draft-recovery' }

function extractFromSharedType(shared: unknown): string {
  if (shared instanceof XmlFragment || shared instanceof XmlElement) {
    const parts: string[] = []
    shared.toArray().forEach((child) => {
      const value = extractFromSharedType(child)
      if (value !== '') {
        parts.push(value)
      }
    })
    return parts.join(shared instanceof XmlFragment ? '\n' : '')
  }

  if (shared instanceof XmlText || shared instanceof YText) {
    return shared.toString()
  }

  return ''
}

/**
 * Reconstruct a detached read-only Y.Doc from a retired generation draft.
 * The caller owns and must destroy the returned YDoc when finished.
 */
export function materializeDraftDoc(draft: CollaborationDraft): YDoc {
  return recoverDraft(draft).doc
}

function recoverDraft(draft: CollaborationDraft): { doc: YDoc, partial: boolean } {
  let doc = new YDoc()
  let partial = !draft.stateBase64
  if (draft.stateBase64) {
    try {
      applyUpdate(doc, fromBase64(draft.stateBase64), ORIGIN)
    } catch {
      // A failed update can leave partially applied structs. Replay the tail into a clean doc.
      doc.destroy()
      doc = new YDoc()
      partial = true
    }
  }

  for (const raw of draft.envelopes) {
    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      partial = true
      continue
    }
    const body = (payload as { b?: unknown } | null)?.b
    if (typeof body !== 'string' || body === '') {
      partial = true
      continue
    }
    try {
      applyUpdate(doc, fromBase64(body), ORIGIN)
    } catch (error) {
      doc.destroy()
      throw error
    }
  }

  return { doc, partial }
}

function resolveSharedText(doc: YDoc, key: string): string {
  const raw = doc.share.get(key)
  if (raw === undefined) {
    return ''
  }
  if (raw instanceof XmlFragment || raw instanceof XmlElement || raw instanceof XmlText || raw instanceof YText) {
    return extractFromSharedType(raw)
  }

  // After Y.applyUpdate on a fresh YDoc, unaccessed roots sit as untyped AbstractType
  // placeholders until typed via doc.getXmlFragment() or doc.getText().
  const firstContent = (raw as { _start?: { content?: unknown } })._start?.content as
    | { str?: unknown; type?: unknown }
    | undefined

  if (firstContent && typeof firstContent.str === 'string') {
    return doc.getText(key).toString()
  }

  try {
    return extractFromSharedType(doc.getXmlFragment(key))
  } catch {
    try {
      return doc.getText(key).toString()
    } catch {
      return ''
    }
  }
}

/**
 * Extract plain readable text from a retired draft's shared Yjs root without touching the live room doc.
 */
export function extractDraftText(draft: CollaborationDraft, field = 'default'): string {
  return inspectDraft(draft, field).text
}

function sharedText(doc: YDoc, field: string): string {
  if (doc.share.has(field)) {
    return resolveSharedText(doc, field)
  }

  const parts: string[] = []
  for (const key of doc.share.keys()) {
    const value = resolveSharedText(doc, key)
    if (value !== '') {
      parts.push(value)
    }
  }

  return parts.join('\n')
}

export function inspectDraft(draft: CollaborationDraft, field = 'default'): CollaborationDraftPreview {
  const { doc, partial } = recoverDraft(draft)
  try {
    return Object.freeze({
      generation: draft.generation,
      capturedAt: draft.capturedAt ?? draft.updatedAt ?? null,
      pendingCount: draft.pendingCount ?? draft.envelopes.length,
      bytes: draft.bytes,
      text: sharedText(doc, field),
      partial,
    })
  } finally {
    doc.destroy()
  }
}
