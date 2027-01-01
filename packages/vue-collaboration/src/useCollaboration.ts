import { CollaborationCompatibilityError } from './compatibility'
import { computed, ref, shallowRef, watch, type ComputedRef, type Ref, type ShallowRef } from 'vue'
import { Doc as YDoc, encodeStateAsUpdate, encodeStateVector } from 'yjs'
import type { CollaborationSession, CollaborationStatus, NodeId, VaulterClient } from '@vaulter/vue'
import type { CollaborationDraft } from './draft'
import type { DraftStore } from './draft-store'
import {
  createEnvelopeQueue,
  DEFAULT_MAX_QUEUED_BYTES,
  fromBase64,
  toBase64,
  uuidV4,
  type EnvelopeQueue,
  type EnvelopeQueueOptions,
} from './envelope'
import { fetchCollaborationSession, type CollaborationOptions, type ResolvedCollaborationSession } from './session'
import { deriveDurabilityEvidence, deriveStatus, type CollaborationEvidence } from './status'
import {
  openTransport,
  writerBinding,
  type AwarenessLike,
  type Collaborator,
  type CollaborationEnd,
  type CollaborationTransportHandle,
} from './transport'

/** A connect() was overtaken by a newer connect()/reopen/disconnect(): not a failure of the session. */
export class CollaborationCancelledError extends Error {
  constructor() {
    super('[Vaulter] The collaboration connection was cancelled.')
    this.name = 'CollaborationCancelledError'
  }
}

/** The knobs of the update queue (src/envelope.ts); the defaults are 1000 updates and 8 MiB. */
export type EnvelopeSettings = Pick<
  EnvelopeQueueOptions,
  'maxQueuedUpdates' | 'maxQueuedBytes' | 'newId' | 'hash' | 'schedule'
>

export type { CollaborationDraft }
export type CollaborationIssue = 'reauthentication_required'

// Compare identities from granted sessions only. Token validation belongs to the server.
function actorIdentity(token: string): string | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const payload = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
    const { sub, sub_type } = JSON.parse(new TextDecoder().decode(fromBase64(payload)))
    if (typeof sub !== 'string' && typeof sub !== 'number') return null
    return JSON.stringify([sub_type, String(sub)])
  } catch {
    return null
  }
}

export interface DraftPersistenceOptions {
  /** Stable authenticated host identities. Use an actor id qualified by its type. */
  tenant: string | null
  actor: string
  /** Optional authority / origin discriminator for DraftStore branch keys. */
  authority?: string
}

export interface CollaborationOverlayEvent {
  readonly t: 'overlay'
}

/** Drafts are opt-in and scoped to the host identity, resource and generation. */
function indexedDrafts({ tenant, actor }: DraftPersistenceOptions, resource: NodeId) {
  const prefix = [JSON.stringify(tenant), actor, resource]
  // Include legacy [...prefix, generation] keys. New keys order branches within a generation
  // and a per-capture UUID prevents two tabs writing in the same millisecond from colliding.
  const range = () => IDBKeyRange.bound([...prefix, 0], [...prefix, []])
  const keys = new WeakMap<CollaborationDraft, IDBValidKey>()
  let sequence = 0
  let active: IDBValidKey | undefined

  async function run<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('vaulter-collaboration-drafts', 1)
      request.onupgradeneeded = () => { request.result.createObjectStore('drafts') }
      let blocked = false
      request.onblocked = () => {
        blocked = true
        reject(new Error('Draft storage blocked'))
      }
      request.onsuccess = () => blocked ? request.result.close() : resolve(request.result)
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

  return {
    async load(): Promise<CollaborationDraft | null> {
      const cursor = await run('readonly', (store) => {
        const request = store.openCursor(range())
        request.onsuccess = () => {
          const row = request.result
          // A reconnect in this tab still has its original queue. Never offer it twice.
          if (row && active && indexedDB.cmp(row.primaryKey, active) === 0) row.continue()
        }
        return request
      })
      if (!cursor) return null
      const draft: CollaborationDraft = cursor.value
      keys.set(draft, cursor.primaryKey)
      return draft
    },
    async save(draft: CollaborationDraft, retired: boolean): Promise<void> {
      // Replace only our own in-flight snapshot. A retired branch keeps its key forever.
      const key = active ?? [...prefix, draft.generation, draft.capturedAt ?? '', sequence++, uuidV4()]
      active = retired ? undefined : key
      await run('readwrite', store => store.put(draft, key))
      keys.set(draft, key)
    },
    async acknowledged(): Promise<void> {
      const key = active
      active = undefined
      if (key) await run('readwrite', store => store.delete(key))
    },
    async discard(draft: CollaborationDraft): Promise<void> {
      const key = keys.get(draft)
      if (key === undefined) return
      await run('readwrite', (store) => {
        const request = store.get(key)
        // Another tab may already have updated the displayed snapshot.
        request.onsuccess = () => {
          if (request.result && request.result.updatedAt === draft.updatedAt
            && JSON.stringify(request.result.envelopes) === JSON.stringify(draft.envelopes)) store.delete(key)
        }
        return request
      })
    },
    clear() {
      active = undefined
      return run('readwrite', store => store.delete(range()))
    },
  }
}

export interface UseCollaborationOptions extends CollaborationOptions {
  /** The API client that asks for the session. */
  client: VaulterClient
  /**
   * Called after the hub ended the room's generation (`epoch_changed`, a restore) and a new
   * `Y.Doc` replaced the old one. The document's ETag carries the epoch, so the host re-reads
   * the content here (`useDocument().load()`) before the next save.
   */
  onEpochChanged?: () => void | Promise<void>
  /** The update queue settings. */
  envelope?: EnvelopeSettings
  /** Opt into keeping pending edits and retired drafts in the browser's IndexedDB. */
  draftPersistence?: DraftPersistenceOptions
  /** Optional custom durable DraftStore implementation (defaults to IndexedDB when opted in). */
  draftStore?: DraftStore
}

export interface UseCollaborationReturn {
  /**
   * The `Y.Doc` to bind to TipTap via the Collaboration extension. It is REPLACED when the
   * hub ends the room's generation (a restore): rebind the editor to the new value and
   * never copy the old document's content over.
   */
  doc: ShallowRef<YDoc>
  /** The current draft for review. Later branches wait until the user resolves this one. */
  draft: Readonly<ShallowRef<CollaborationDraft | null>>
  /** Where retired drafts are stored ('indexeddb' | 'memory' | 'unavailable'). */
  draftPersistence: Readonly<Ref<'indexeddb' | 'memory' | 'unavailable'>>
  /** Discard just the displayed draft and reveal the next one, if any. */
  discardDraft: () => Promise<void>
  awareness: ComputedRef<AwarenessLike | null>
  overlayEvents: (handler: (event: CollaborationOverlayEvent) => void) => () => void
  invalidateOverlay: () => void
  /** The resolved backend session descriptor (null until connected). */
  session: ShallowRef<CollaborationSession | null>
  /** The live transport handle (null until connected). */
  handle: ShallowRef<CollaborationTransportHandle | null>
  /** True while the session handshake is in flight. */
  connecting: Ref<boolean>
  /** A live connection flag (first-handshake/disconnect from the provider). */
  connected: Ref<boolean>
  /**
   * Whether writes are disallowed: a read-only session, an outdated editor schema, or a session
   * that cannot keep the edits safe (the update queue failed, the backend refused the state).
   * After an epoch change, writes stay disabled until the replacement session and queue are set up.
   */
  readOnly: ComputedRef<boolean>
  issue: Readonly<Ref<CollaborationIssue | null>>
  /** True when the session's schema is newer than `supportedSchemaVersion`. */
  schemaOutdated: Ref<boolean>
  /** The save status of the local edits; only the backend's ack makes it `saved`. */
  status: Ref<CollaborationStatus>
  /** Structured 4-stage durability evidence (idle -> local_draft -> synced_to_peers -> persisted -> checkpointed_revision). */
  evidence: ComputedRef<CollaborationEvidence>
  /** The remote participants (awareness); empty when the transport has no presence. */
  collaborators: Ref<Collaborator[]>
  /** Any error from the session fetch / build / save. */
  error: Ref<unknown>
  /** Fetch the session AND open the Yjs provider. Resolves to the live handle. */
  connect: () => Promise<CollaborationTransportHandle>
  /** Close the live connection (idempotent). Unacknowledged updates stay queued for the next connect(). */
  disconnect: () => void
  /** Close the connection AND drop the update queue: the end of this composable's life. */
  dispose: () => void
}

/**
 * Open a realtime collaboration session for a document node: fetch the session, open the
 * Hocuspocus provider over a fresh `Y.Doc`, and keep it open across the hub's terminal closes:
 *
 *   - 4409 `epoch_changed` (the document was restored): the old provider and `Y.Doc` are
 *     destroyed, a new session is fetched and a NEW `Y.Doc` replaces `doc` — the old state is
 *     never merged into the restored document; `onEpochChanged` then lets the host re-read
 *     the content (and its ETag);
 *   - 4001 (token expired): resend pending updates with their original ids only after a
 *     compatible write grant for the same room. A read grant retires pending edits for review.
 *   - 4403 (access refused): clear local drafts and pending edits before requesting a new grant.
 *   - 4422 `store_refused` (the backend refused the state itself): NOT reopened — the same
 *     state would be refused again; `error` is set and the editor stays disconnected.
 *
 * Every local update goes to the hub in an envelope with its own id and stays queued until the
 * backend's ack (src/envelope.ts); `status` is `saved` only then. The content always comes from
 * the hub; do not seed the editor in collaborative mode. Mount a read-only editor while
 * `readOnly` is true; call `dispose()` on unmount.
 */
export function useCollaboration(nodeId: NodeId, options: UseCollaborationOptions): UseCollaborationReturn {
  const client = options.client

  const doc = shallowRef(new YDoc())
  const draft = shallowRef<CollaborationDraft | null>(null)
  const waitingDrafts: CollaborationDraft[] = []
  let draftRevision = 0
  const issue = ref<CollaborationIssue | null>(null)
  let actor: string | null = null
  let hasIndexedDb = false
  if (options.draftPersistence?.actor.trim()) {
    // Even reading the IndexedDB property can throw in a restricted browser context.
    try {
      hasIndexedDb = !!globalThis.indexedDB && !!globalThis.IDBKeyRange
    } catch { /* warn before the user closes the page */ }
  }
  const draftPersistenceMode = ref<'indexeddb' | 'memory' | 'unavailable'>(
    options.draftPersistence ? (hasIndexedDb ? 'indexeddb' : 'unavailable') : 'memory',
  )
  const storedDrafts = options.draftPersistence && hasIndexedDb
    ? indexedDrafts(options.draftPersistence, nodeId)
    : undefined
  const activeBranchId = uuidV4()
  const localSaved = ref(false)
  let durableThrough = 0
  const session = shallowRef<CollaborationSession | null>(null)
  const handle = shallowRef<CollaborationTransportHandle | null>(null)
  const awareness = computed(() => handle.value?.provider.awareness ?? null)
  const connecting = ref(false)
  const connected = ref(false)
  const sessionReadOnly = ref(false)
  const queueFailed = ref(false)
  const refused = ref(false)
  // The replacement document awaits an update queue and a host notification.
  const freshDocPending = ref(false)
  const schemaOutdated = ref(false)
  const status = ref<CollaborationStatus>('pending')
  const evidenceTick = ref(0)
  const collaborators = ref<Collaborator[]>([])
  const error = ref<unknown>(null)
  const readOnly = computed(() => freshDocPending.value || sessionReadOnly.value || queueFailed.value || refused.value
    || (session.value?.options.writer_binding === true && !writerBinding(doc.value).ready.value))

  let lastSyncedAt: string | null = null
  let lastPersistedAt: string | null = null
  let lastCheckpointedAt: string | null = null
  let lastCheckpointedRevisionId: string | null = null
  let peerSeenCount = 0
  let syncedPeerClock = 0
  let ackedClock = 0
  let checkpointedClock = 0
  let seenTimer: ReturnType<typeof setTimeout> | undefined

  const evidence = computed<CollaborationEvidence>(() => {
    void evidenceTick.value
    const currentDraft = draft.value
    const failed = queueFailed.value || refused.value || (error.value !== null && !connected.value && (queue?.pendingCount ?? 0) === 0 && currentDraft === null)

    return deriveDurabilityEvidence({
      synced: connected.value,
      pending: queue?.pendingCount ?? 0,
      acknowledged: queue?.acknowledged ?? false,
      failed,
      draftBytes: currentDraft?.bytes ?? 0,
      hubMode: queue?.hubMode ?? null,
      profile: queue?.profile ?? null,
      stopReason: queue?.stopReason ?? null,
      localClock: queue?.localClock ?? 0,
      syncedPeerClock,
      ackedClock,
      checkpointedClock,
      peerSeenCount,
      lastSyncedAt,
      lastPersistedAt,
      lastCheckpointedAt,
      lastCheckpointedRevisionId,
      lastReceipt: queue?.lastReceipt ?? null,
      localSaved: localSaved.value,
      durableThrough: Math.max(durableThrough, queue?.durableThrough ?? 0),
    })
  })

  let stopWatchers: Array<() => void> = []
  // Every connect(), reopen and disconnect() starts a new generation. A session answer that
  // belongs to an older one is dropped, or it would open a second provider next to the live one.
  let generation = 0
  // The queue belongs to one document of one generation; it outlives the transports of that room.
  let queue: EnvelopeQueue | null = null
  let queueDoc: YDoc | null = null
  let draftWork = Promise.resolve()
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined
  let snapshotPending = false
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let removeRetryListeners: (() => void) | undefined
  let reconnectAttempts = 0
  const overlayHandlers = new Set<(event: CollaborationOverlayEvent) => void>()

  function persistDraft(action: (store: NonNullable<typeof storedDrafts>) => Promise<unknown>): void {
    if (!storedDrafts) return
    const mine = generation
    draftWork = draftWork.then(async () => {
      try {
        await action(storedDrafts)
        if (mine === generation && draftPersistenceMode.value === 'unavailable') {
          draftPersistenceMode.value = 'indexeddb'
        }
      } catch {
        if (mine === generation) {
          draftPersistenceMode.value = 'unavailable'
        }
      }
    })
  }

  function loadDraft(mine: number, discarded?: CollaborationDraft): void {
    if (!discarded && draft.value !== null) return
    const revision = draftRevision
    const canRestore = () => mine === generation && revision === draftRevision && draft.value === null
    persistDraft(async (store) => {
      if (discarded) await store.discard(discarded)
      if (!canRestore()) return
      const restored = await store.load()
      if (canRestore() && restored !== null) {
        draft.value = restored
        evidenceTick.value += 1
      }
    })
  }

  async function discardDraft(): Promise<void> {
    const current = draft.value
    if (!current) return
    draftRevision += 1
    draft.value = waitingDrafts.shift() ?? null
    evidenceTick.value += 1
    loadDraft(generation, current)
    await draftWork
  }

  function pauseForReauthentication(): void {
    sessionReadOnly.value = true
    issue.value = 'reauthentication_required'
    resetDoc(true)
    draftRevision += 1
    draft.value = null
    waitingDrafts.length = 0
  }

  function revokeAccess(clearDocument = false): void {
    sessionReadOnly.value = true
    draftRevision += 1
    draft.value = null
    waitingDrafts.length = 0
    persistDraft(store => store.clear())
    if (clearDocument || queue?.pendingCount) resetDoc(false)
  }

  function refreshStatus(): void {
    queueFailed.value = queue?.failure != null
    status.value = deriveStatus({
      synced: connected.value,
      pending: queue?.pendingCount ?? 0,
      acknowledged: queue?.acknowledged ?? false,
      failed: queueFailed.value || refused.value,
    })
    evidenceTick.value += 1
  }

  function captureDraft(updates: EnvelopeQueue): CollaborationDraft {
    const encoded = encodeStateAsUpdate(doc.value)
    const maxDraftBytes = options.envelope?.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES
    const stateBase64 = encoded.byteLength > 0 && encoded.byteLength <= maxDraftBytes ? toBase64(encoded) : undefined
    const capturedAt = new Date().toISOString()
    return Object.freeze({
      generation: updates.generation,
      envelopes: updates.snapshot(),
      bytes: updates.pendingBytes,
      updatedAt: capturedAt,
      capturedAt,
      pendingCount: updates.pendingCount,
      localStep: updates.localClock,
      durableThrough: Math.max(durableThrough, updates.durableThrough),
      branchId: activeBranchId,
      ...(stateBase64 !== undefined ? { stateBase64 } : {}),
    })
  }

  function flushSnapshot(): void {
    if (snapshotTimer === undefined) return
    clearTimeout(snapshotTimer)
    snapshotTimer = undefined
    if (!queue?.pendingCount) return
    const pending = captureDraft(queue)
    snapshotPending = true
    persistDraft(async (store) => {
      await store.save(pending, false)
      localSaved.value = true
      durableThrough = Math.max(durableThrough, pending.localStep ?? 0)
      evidenceTick.value += 1
    })
  }

  function queueChanged(): void {
    refreshStatus()
    if (!storedDrafts) return
    if (queue?.pendingCount) {
      // Coalesce bursts. A fast ACK cancels the expensive Y.Doc encoding altogether.
      snapshotTimer ??= setTimeout(flushSnapshot, connected.value ? 200 : 50)
    } else {
      clearTimeout(snapshotTimer)
      snapshotTimer = undefined
      if (snapshotPending) persistDraft(store => store.acknowledged())
      snapshotPending = false
    }
  }

  if (storedDrafts && typeof window !== 'undefined') window.addEventListener('pagehide', flushSnapshot)

  function dropQueue(): void {
    clearTimeout(snapshotTimer)
    snapshotTimer = undefined
    snapshotPending = false
    queue?.destroy()
    queue = null
    queueDoc = null
  }

  /** The queue of the current document and generation (a new one when the document was replaced). */
  function queueFor(epoch: number): EnvelopeQueue {
    if (queue !== null && queueDoc === doc.value && queue.generation === epoch) {
      return queue
    }
    dropQueue()
    queue = createEnvelopeQueue({
      ...options.envelope,
      doc: doc.value,
      generation: epoch,
      onChange: queueChanged,
    })
    queueDoc = doc.value

    return queue
  }

  /** The session for generation `mine`, or null when a newer connect()/reopen/disconnect() took over. */
  async function resolveSession(mine: number): Promise<ResolvedCollaborationSession | null> {
    if (mine === generation) {
      connecting.value = true
      error.value = null
    }
    try {
      const resolved = await fetchCollaborationSession(client, nodeId, options)
      if (mine !== generation) {
        return null
      }
      const nextActor = actorIdentity(resolved.session.token)
      if (actor !== null && actor !== nextActor) revokeAccess(true)
      actor = nextActor
      issue.value = null
      const wasReadOnly = sessionReadOnly.value
      session.value = resolved.session
      schemaOutdated.value = resolved.schemaOutdated
      // Do this before constructing a provider. Yjs also synchronizes the document independently
      // of the envelope queue. Only the original writer's unconfirmed edits belong in a draft.
      if (resolved.readOnly) sessionReadOnly.value = true
      if (queue && ((wasReadOnly && !resolved.readOnly) || (resolved.readOnly && queue.pendingCount > 0))) {
        resetDoc(!wasReadOnly)
      }
      return resolved
    } catch (caught) {
      if (mine !== generation) return null
      const httpStatus = (caught as { status?: unknown })?.status
      if (httpStatus === 401) pauseForReauthentication()
      else if (httpStatus === 403 || httpStatus === 404) revokeAccess(true)
      if (caught instanceof CollaborationCompatibilityError) stopIncompatibleSession()
      error.value = caught
      refreshStatus()
      throw caught
    } finally {
      if (mine === generation) {
        connecting.value = false
      }
    }
  }

  function cancelReconnect(): void {
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
    removeRetryListeners?.()
    removeRetryListeners = undefined
  }

  function teardown(): void {
    cancelReconnect()
    clearTimeout(seenTimer)
    seenTimer = undefined
    for (const stop of stopWatchers) {
      stop()
    }
    stopWatchers = []
    // Nothing is sent to a transport that is going away; the queue keeps what is not acknowledged.
    queue?.bind(null)
    handle.value?.destroy()
    handle.value = null
    connected.value = false
    collaborators.value = []
    refreshStatus()
  }

  function resetDoc(keepDraft = true): void {
    if (keepDraft && queue !== null && queue.pendingCount > 0) {
      const retired = captureDraft(queue)
      draftRevision += 1
      if (issue.value !== 'reauthentication_required') {
        if (draft.value === null) draft.value = retired
        else waitingDrafts.push(retired)
      }
      persistDraft(store => store.save(retired, true))
    }
    syncedPeerClock = 0
    ackedClock = 0
    checkpointedClock = 0
    peerSeenCount = 0
    lastPersistedAt = null
    lastCheckpointedAt = null
    lastCheckpointedRevisionId = null
    dropQueue()
    doc.value.destroy()
    doc.value = new YDoc()
  }

  function open({ session: resolved, readOnly }: ResolvedCollaborationSession): CollaborationTransportHandle {
    const live = openTransport(resolved, { doc: doc.value, ...options.providers }, (binding) => {
      queueFor(resolved.generation).receive(binding)
    })
    const updates = queueFor(resolved.generation)
    const activeDoc = doc.value

    if (live.connected.value) {
      reconnectAttempts = 0
      lastSyncedAt ??= new Date().toISOString()
    }

    function scheduleSeen(): void {
      if (seenTimer !== undefined || !connected.value) return
      seenTimer = setTimeout(() => {
        seenTimer = undefined
        if (!connected.value || doc.value !== activeDoc) return
        try {
          live.sendStateless(JSON.stringify({
            t: 'seen',
            g: resolved.generation,
            sv: toBase64(encodeStateVector(activeDoc)),
          }))
        } catch {
          // Best-effort telemetry.
        }
      }, 100)
    }

    const onRemoteUpdate = (_update: Uint8Array, origin: unknown): void => {
      if (live.provider.remoteOrigin !== undefined && origin === live.provider.remoteOrigin && connected.value) {
        scheduleSeen()
      }
    }
    activeDoc.on('update', onRemoteUpdate)

    updates.bind({ send: live.sendStateless, remoteOrigin: live.provider.remoteOrigin, readOnly })
    handle.value = live
    connected.value = live.connected.value
    collaborators.value = live.collaborators.value
    stopWatchers.push(
      () => activeDoc.off('update', onRemoteUpdate),
      watch(live.connected, (value) => {
        connected.value = value
        if (value) {
          reconnectAttempts = 0
          lastSyncedAt = new Date().toISOString()
        }
        updates.setReady(value)
        refreshStatus()
      }, { flush: 'sync' }),
      watch(live.collaborators, (value) => { collaborators.value = value }),
      live.onStateless((message) => {
        if (handle.value !== live) return
        if (message === '{"t":"overlay"}') {
          for (const handler of overlayHandlers) handler({ t: 'overlay' })
          return
        }
        let parsed: Record<string, unknown> | null = null
        try {
          const decoded = JSON.parse(message) as unknown
          if (typeof decoded === 'object' && decoded !== null) {
            parsed = decoded as Record<string, unknown>
          }
        } catch {
          // Ignore malformed JSON frames.
        }

        // The transport forwards an accepted strict binding before unlocking the writer.
        if (parsed?.t === 'binding') return
        if (parsed?.t === 'access' && parsed.mode === 'read') {
          if (sessionReadOnly.value) return
          updates.bind({ send: live.sendStateless, remoteOrigin: live.provider.remoteOrigin, readOnly: true })
          sessionReadOnly.value = true
          live.readOnly = true
          session.value = { ...resolved, mode: 'read' }
          // Keep the clean reader connected. An optimistic branch must be detached before resync.
          if (updates.pendingCount > 0) reopen('write_revoked')
          return
        }
        if (parsed?.t === 'status' && !sessionReadOnly.value) {
          // A strict head can outlive the PHP setting. Older Hubs send status without a profile or binding.
          const binding = resolved.options.writer_binding === true
          const legacy = parsed.profile === undefined && (parsed.mode === 'buffered' || parsed.mode === 'durable')
          if ((!binding && parsed.profile === 'strict') || (binding && legacy)) {
            reopen('connection_failed', new CollaborationCompatibilityError('strict_binding_required'))
            return
          }
        }

        const previousReceipt = updates.lastReceipt
        if (updates.receive(message)) {
          if (updates.lastReceipt !== previousReceipt) {
            lastPersistedAt = new Date().toISOString()
            ackedClock = updates.localClock
            refreshStatus()
          }
          return
        }

        if (parsed?.t === 'seen' && parsed.g === resolved.generation) {
          peerSeenCount += 1
          syncedPeerClock = Math.max(syncedPeerClock, updates.localClock)
          refreshStatus()
        } else if (parsed?.t === 'checkpoint' && parsed.g === resolved.generation) {
          if (typeof parsed.revision_id === 'string' && parsed.revision_id !== '') {
            lastCheckpointedRevisionId = parsed.revision_id
            lastCheckpointedAt = new Date().toISOString()
            checkpointedClock = updates.localClock
          }
          refreshStatus()
        }
      }),
      live.onEnd((end, issue) => {
        if (handle.value === live) reopen(end, issue)
      }),
    )
    updates.setReady(connected.value)
    // A synchronous host watcher can type as soon as the editor unlocks. Its queue must be ready.
    sessionReadOnly.value = readOnly
    refused.value = false
    refreshStatus()
    freshDocPending.value = false

    return live
  }

  function stopIncompatibleSession(): void {
    refused.value = true
    if (!sessionReadOnly.value && queue && queue.pendingCount > 0) {
      // A manual retry must not replay this branch. Only an actual epoch change triggers onEpochChanged.
      resetDoc()
    }
  }

  function reopen(end: CollaborationEnd, issue?: CollaborationCompatibilityError): void {
    const previousRoom = session.value?.options.room
    const previousGeneration = session.value?.generation
    const mine = ++generation
    teardown()
    const identityRefused = end === 'forbidden' || end === 'unauthorized'
    if (identityRefused || end === 'document_gone') revokeAccess(end === 'document_gone')
    if (end === 'write_revoked') {
      sessionReadOnly.value = true
      resetDoc()
      refreshStatus()
    }
    if (end === 'epoch_changed') {
      freshDocPending.value = true
      resetDoc()
      refreshStatus()
    }

    if (end === 'connection_failed') {
      // Keep pending edits queued and pause writes until the replacement grant arrives.
      if (issue) stopIncompatibleSession()
      else refused.value = true
      error.value = issue ?? new CollaborationCompatibilityError('hub_unavailable')
      refreshStatus()
      if (!issue) scheduleRejoin(1000, true)
      return
    }
    if (end === 'store_refused' || end === 'document_gone' || end === 'too_large') {
      refused.value = true
      const messages = {
        store_refused: 'The collaboration hub could not save this document (the backend refused its state).',
        document_gone: 'The collaboration document is no longer available.',
        too_large: 'The collaboration hub exceeded a document or update size limit.',
      }
      error.value = new Error(messages[end])
      refreshStatus()
      return
    }

    function scheduleRejoin(initialDelay: number, wakeOnRecovery: boolean, retryAfterSeconds = 0): void {
      if (mine !== generation) return
      // Reserve room for up to 20% jitter even at the 30s cap.
      const base = Math.min(25_000, initialDelay * 2 ** Math.min(reconnectAttempts++, 7))
      const delay = Math.max(retryAfterSeconds * 1000, base + Math.floor(Math.random() * base * 0.2))
      reconnectTimer = setTimeout(rejoin, delay)
      if (!wakeOnRecovery || typeof window === 'undefined' || typeof document === 'undefined') return

      function onVisible(): void {
        if (document.visibilityState === 'visible') void rejoin()
      }
      window.addEventListener('online', rejoin)
      document.addEventListener('visibilitychange', onVisible)
      removeRetryListeners = () => {
        window.removeEventListener('online', rejoin)
        document.removeEventListener('visibilitychange', onVisible)
      }
    }

    async function rejoin(): Promise<void> {
      if (mine !== generation) return
      cancelReconnect()
      let grant: ResolvedCollaborationSession | null
      try {
        grant = await resolveSession(mine)
      } catch (caught) {
        // resolveSession already surfaced the error and handled access/compatibility refusals.
        if (mine !== generation || caught instanceof CollaborationCompatibilityError) return
        const failure = caught as { status?: number, retryAfterSeconds?: number | null, name?: string }
        const status = failure?.status
        const network = (status === undefined || status === 0) && failure?.name !== 'AbortError'
        if (network || status === 429 || (status !== undefined && status >= 500 && status < 600)) {
          const retryAfter = failure?.retryAfterSeconds ?? 0
          scheduleRejoin(1000, retryAfter <= 0, retryAfter)
        }
        return
      }
      if (grant === null || mine !== generation) return
      try {
        const resolved = grant.session
        const epochReset = freshDocPending.value
        const generationChanged = resolved.generation !== previousGeneration
        if (!epochReset && (resolved.options.room !== previousRoom || generationChanged)) {
          resetDoc(!identityRefused)
        }
        open(grant)
        loadDraft(mine)
        if (epochReset || generationChanged) await options.onEpochChanged?.()
      } catch (caught) {
        if (mine === generation) error.value = caught
      }
    }

    if (end === 'draining' || end === 'rate_limited' || end === 'handoff') {
      const initialDelay = end === 'rate_limited' ? 2000 : end === 'handoff' ? 250 : 1000
      scheduleRejoin(initialDelay, false)
    } else {
      void rejoin()
    }
  }

  async function connect(): Promise<CollaborationTransportHandle> {
    const mine = ++generation
    const previousRoom = session.value?.options.room
    const previousGeneration = session.value?.generation
    teardown()
    reconnectAttempts = 0
    const grant = await resolveSession(mine)
    if (grant === null) {
      // Superseded while waiting: whoever took over owns the connection now.
      throw new CollaborationCancelledError()
    }

    const resolved = grant.session
    const epochReset = freshDocPending.value
    const generationChanged = previousGeneration !== undefined && resolved.generation !== previousGeneration
    if (!epochReset && (generationChanged || (previousRoom !== undefined && resolved.options.room !== previousRoom))) {
      resetDoc()
    }
    const live = open(grant)
    loadDraft(mine)
    if (epochReset || generationChanged) {
      await options.onEpochChanged?.()
    }

    return live
  }

  function disconnect(): void {
    generation += 1
    teardown()
  }

  function dispose(): void {
    if (storedDrafts && typeof window !== 'undefined') window.removeEventListener('pagehide', flushSnapshot)
    flushSnapshot()
    disconnect()
    dropQueue()
    draft.value = null
    waitingDrafts.length = 0
    overlayHandlers.clear()
    refreshStatus()
  }

  return {
    doc,
    draft,
    draftPersistence: draftPersistenceMode,
    discardDraft,
    awareness,
    overlayEvents: (handler) => {
      overlayHandlers.add(handler)
      return () => { overlayHandlers.delete(handler) }
    },
    invalidateOverlay: () => {
      if (connected.value && !readOnly.value) handle.value?.sendStateless('{"t":"overlay"}')
    },
    session,
    handle,
    connecting,
    connected,
    readOnly,
    issue,
    schemaOutdated,
    status,
    evidence,
    collaborators,
    error,
    connect,
    disconnect,
    dispose,
  }
}
