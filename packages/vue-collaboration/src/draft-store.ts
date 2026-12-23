import type { NodeId } from '@vaulter/vue'
import type { CollaborationDraft } from './draft'
import { uuidV4 } from './envelope'

/** Scope identifying one writer branch across tabs, accounts and generations. */
export interface DraftBranchKey {
  readonly authority: string
  readonly workspace: string | null
  readonly actor: string
  readonly resource: NodeId
  readonly generation: number
  readonly branchId: string
}

export type DraftBranchKeyTuple = readonly [string, string, string, string, number, string]

export interface DraftEnvelopeRecord {
  readonly seq: number
  readonly id: string
  readonly generation: number
  readonly digest: string
  readonly raw: string
  readonly bytes: number
}

export interface DraftStoreAck {
  readonly id: string
  readonly generation: number
  readonly digest: string
  readonly seq?: number
}

export interface DraftStoreResult {
  readonly durableThrough: number
  readonly pendingCount: number
  readonly pendingBytes: number
}

export type DraftBranchScope = Pick<DraftBranchKey, 'authority' | 'workspace' | 'actor' | 'resource'>

/** Persistent storage contract for unacknowledged local updates and retired drafts. */
export interface DraftStore {
  appendPending(
    branch: DraftBranchKey,
    envelope: DraftEnvelopeRecord,
    snapshot?: CollaborationDraft,
  ): Promise<DraftStoreResult>
  markAcknowledged(branch: DraftBranchKey, ack: DraftStoreAck): Promise<DraftStoreResult>
  loadBranches(scope: DraftBranchScope, excludeBranchId?: string): Promise<readonly CollaborationDraft[]>
  retire(branch: DraftBranchKey, snapshot: CollaborationDraft): Promise<DraftStoreResult>
  discard(draft: CollaborationDraft): Promise<void>
  clear?(scope: DraftBranchScope): Promise<void>
}

export function draftBranchKeyTuple(key: DraftBranchKey): DraftBranchKeyTuple {
  return [key.authority, JSON.stringify(key.workspace), key.actor, key.resource, key.generation, key.branchId]
}

/**
 * Highest contiguous local step `seq >= 1` whose record has been durably stored.
 * If step 7 is not yet durable and step 8 is already acknowledged, `durableThrough` stays at 6.
 */
export function computeDurableThrough(durableSteps: ReadonlySet<number>, highestStep: number): number {
  let cursor = 0
  while (cursor < highestStep && durableSteps.has(cursor + 1)) {
    cursor += 1
  }
  return cursor
}

interface StoredBranchRecord {
  draft: CollaborationDraft
  envelopes: DraftEnvelopeRecord[]
  durableSteps: number[]
  highestStep: number
  retired: boolean
}

const SHA256 = /^[0-9a-f]{64}$/i

function digestMatches(expected: string, actual: string): boolean {
  return expected === actual || (SHA256.test(expected) && SHA256.test(actual) && expected.toLowerCase() === actual.toLowerCase())
}

/**
 * IndexedDB-backed implementation of `DraftStore`.
 * New keys are `[authority, JSON.stringify(workspace), actor, resource, generation, branchId]`.
 */
export function createIndexedDbDraftStore(dbName = 'vaulter-collaboration-drafts'): DraftStore {
  const keys = new WeakMap<CollaborationDraft, IDBValidKey>()
  const branchKeys = new Map<string, IDBValidKey>()
  const records = new Map<string, StoredBranchRecord>()
  let sequence = 0

  function branchMapKey(branch: DraftBranchKey): string {
    return JSON.stringify(draftBranchKeyTuple(branch))
  }

  function legacyPrefix(scope: DraftBranchScope): [string, string, string] {
    return [JSON.stringify(scope.workspace), scope.actor, scope.resource]
  }

  function scopeRange(scope: DraftBranchScope): IDBKeyRange {
    const prefix = [scope.authority, JSON.stringify(scope.workspace), scope.actor, scope.resource]
    return IDBKeyRange.bound([...prefix, 0], [...prefix, []])
  }

  function legacyRange(scope: DraftBranchScope): IDBKeyRange {
    const prefix = legacyPrefix(scope)
    return IDBKeyRange.bound([...prefix, 0], [...prefix, []])
  }

  async function run<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName, 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('drafts')) {
          request.result.createObjectStore('drafts')
        }
      }
      let blocked = false
      request.onblocked = () => {
        blocked = true
        reject(new Error('Draft storage blocked'))
      }
      request.onsuccess = () => (blocked ? request.result.close() : resolve(request.result))
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction('drafts', mode)
        const request = operation(transaction.objectStore('drafts'))
        transaction.oncomplete = () => resolve(request.result)
        transaction.onabort = () => reject(transaction.error ?? request.error)
      })
    } finally {
      db.close()
    }
  }

  function resultFor(record: StoredBranchRecord): DraftStoreResult {
    const pendingBytes = record.envelopes.reduce((sum, entry) => sum + entry.bytes, 0)
    return Object.freeze({
      durableThrough: computeDurableThrough(new Set(record.durableSteps), record.highestStep),
      pendingCount: record.envelopes.length,
      pendingBytes,
    })
  }

  function keyFor(branch: DraftBranchKey, retired: boolean): IDBValidKey {
    const id = branchMapKey(branch)
    const existing = branchKeys.get(id)
    if (existing !== undefined) {
      if (retired) branchKeys.delete(id)
      return existing
    }
    const created: IDBValidKey = [...draftBranchKeyTuple(branch), sequence++, uuidV4()]
    if (!retired) branchKeys.set(id, created)
    return created
  }

  return {
    async appendPending(branch, envelope, snapshot) {
      const id = branchMapKey(branch)
      const current = records.get(id) ?? {
        draft: snapshot ?? {
          generation: branch.generation,
          envelopes: [],
          bytes: 0,
          updatedAt: new Date().toISOString(),
          capturedAt: new Date().toISOString(),
          pendingCount: 0,
          branchId: branch.branchId,
        },
        envelopes: [],
        durableSteps: [],
        highestStep: 0,
        retired: false,
      }
      const nextEnvelopes = current.envelopes.some((item) => item.id === envelope.id)
        ? current.envelopes
        : [...current.envelopes, envelope]
      const nextSteps = new Set(current.durableSteps)
      nextSteps.add(envelope.seq)
      const highestStep = Math.max(current.highestStep, envelope.seq)
      const durableThrough = computeDurableThrough(nextSteps, highestStep)
      const bytes = nextEnvelopes.reduce((sum, entry) => sum + entry.bytes, 0)
      const updatedAt = snapshot?.updatedAt ?? new Date().toISOString()
      const nextDraft: CollaborationDraft = Object.freeze({
        ...(snapshot ?? current.draft),
        generation: branch.generation,
        envelopes: Object.freeze(nextEnvelopes.map((entry) => entry.raw)),
        bytes,
        updatedAt,
        capturedAt: snapshot?.capturedAt ?? updatedAt,
        pendingCount: nextEnvelopes.length,
        localStep: highestStep,
        durableThrough,
        branchId: branch.branchId,
      })
      const key = keyFor(branch, false)
      await run('readwrite', (store) => store.put(nextDraft, key))
      keys.set(nextDraft, key)
      const nextRecord: StoredBranchRecord = {
        draft: nextDraft,
        envelopes: nextEnvelopes,
        durableSteps: [...nextSteps],
        highestStep,
        retired: false,
      }
      records.set(id, nextRecord)
      return resultFor(nextRecord)
    },

    async markAcknowledged(branch, ack) {
      const id = branchMapKey(branch)
      const current = records.get(id)
      if (!current) {
        return Object.freeze({ durableThrough: 0, pendingCount: 0, pendingBytes: 0 })
      }
      if (ack.generation !== branch.generation) {
        return resultFor(current)
      }
      const index = current.envelopes.findIndex(
        (entry) => entry.id === ack.id && entry.generation === ack.generation && digestMatches(entry.digest, ack.digest),
      )
      if (index < 0) {
        return resultFor(current)
      }
      const nextEnvelopes = current.envelopes.filter((_, i) => i !== index)
      const durableSteps = new Set(current.durableSteps)
      const durableThrough = computeDurableThrough(durableSteps, current.highestStep)
      const key = branchKeys.get(id)
      if (nextEnvelopes.length === 0) {
        branchKeys.delete(id)
        records.delete(id)
        if (key !== undefined) {
          await run('readwrite', (store) => store.delete(key))
        }
        return Object.freeze({ durableThrough, pendingCount: 0, pendingBytes: 0 })
      }
      const bytes = nextEnvelopes.reduce((sum, entry) => sum + entry.bytes, 0)
      const nextDraft: CollaborationDraft = Object.freeze({
        ...current.draft,
        envelopes: Object.freeze(nextEnvelopes.map((entry) => entry.raw)),
        bytes,
        pendingCount: nextEnvelopes.length,
        durableThrough,
      })
      if (key !== undefined) {
        await run('readwrite', (store) => store.put(nextDraft, key))
        keys.set(nextDraft, key)
      }
      const nextRecord: StoredBranchRecord = {
        ...current,
        draft: nextDraft,
        envelopes: nextEnvelopes,
      }
      records.set(id, nextRecord)
      return resultFor(nextRecord)
    },

    async loadBranches(scope, excludeBranchId) {
      const found: CollaborationDraft[] = []
      const ranges = [scopeRange(scope), legacyRange(scope)]
      for (const range of ranges) {
        const rows = await run('readonly', (store) => {
          const request = store.openCursor(range)
          const collected: Array<{ key: IDBValidKey, value: CollaborationDraft }> = []
          request.onsuccess = () => {
            const cursor = request.result
            if (!cursor) return
            collected.push({ key: cursor.primaryKey, value: cursor.value as CollaborationDraft })
            cursor.continue()
          }
          return {
            get result() { return collected },
          } as unknown as IDBRequest<Array<{ key: IDBValidKey, value: CollaborationDraft }>>
        })
        for (const row of rows) {
          if (excludeBranchId && row.value.branchId === excludeBranchId) continue
          keys.set(row.value, row.key)
          found.push(row.value)
        }
      }
      return Object.freeze(found)
    },

    async retire(branch, snapshot) {
      const id = branchMapKey(branch)
      const current = records.get(id)
      const key = keyFor(branch, true)
      const nextDraft: CollaborationDraft = Object.freeze({
        ...snapshot,
        branchId: branch.branchId,
        ...(current ? { localStep: current.highestStep, durableThrough: resultFor(current).durableThrough } : {}),
      })
      await run('readwrite', (store) => store.put(nextDraft, key))
      keys.set(nextDraft, key)
      records.delete(id)
      return current
        ? resultFor(current)
        : Object.freeze({ durableThrough: 0, pendingCount: snapshot.pendingCount ?? snapshot.envelopes.length, pendingBytes: snapshot.bytes })
    },

    async discard(draft) {
      const key = keys.get(draft)
      if (key === undefined) return
      await run('readwrite', (store) => {
        const request = store.get(key)
        request.onsuccess = () => {
          if (
            request.result
            && request.result.updatedAt === draft.updatedAt
            && JSON.stringify(request.result.envelopes) === JSON.stringify(draft.envelopes)
          ) {
            store.delete(key)
          }
        }
        return request
      })
    },

    async clear(scope) {
      await run('readwrite', (store) => store.delete(scopeRange(scope)))
      await run('readwrite', (store) => store.delete(legacyRange(scope)))
      const prefix = JSON.stringify([scope.authority, JSON.stringify(scope.workspace), scope.actor, scope.resource]).slice(0, -1)
      for (const key of branchKeys.keys()) {
        if (key.startsWith(prefix)) branchKeys.delete(key)
      }
      for (const key of records.keys()) {
        if (key.startsWith(prefix)) records.delete(key)
      }
    },
  }
}
