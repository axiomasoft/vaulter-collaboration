import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import * as Y from 'yjs'
import { activeTraceparent, normalizeTraceparent, withoutTraceContext, withTraceparent } from './backend.js'
import { registryFor } from './document-projections.js'
import { buildSeed, sha256Hex } from './persistence.js'
import { createRoomSequencer, refusal } from './room-sequencer.js'

const TICK_MS = 1000
const RENEW_MS = 4000
const TAKEOVER_MS = 16_000

export function roomKey({ authorityId = null, tenantId = null, driveId = null, documentId, generation }) {
  return JSON.stringify([
    authorityId ?? '',
    tenantId ?? '',
    driveId ?? '',
    String(documentId ?? ''),
    Number(generation),
  ])
}

function nonempty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function scopeOf(target, defaultAuthorityId) {
  return {
    authorityId: target?.authorityId ?? target?.authority_id ?? defaultAuthorityId ?? null,
    tenantId: target?.tenantId ?? target?.tenant_id ?? target?.tenant ?? null,
    driveId: target?.driveId ?? target?.drive_id ?? target?.drive ?? null,
    documentId: target?.documentId ?? target?.document_id ?? target?.document ?? null,
    generation: target?.generation,
  }
}

/** Owns leases and replays the journal for live rooms and background work. */
export function createStrictRooms({
  documentProjections,
  backend,
  backendOptions,
  conf,
  log,
  enabled,
  canLoad = () => true,
  onCatchUp = () => {},
  onCasAttempt = () => {},
  onBaseMovedRetry = () => {},
}) {
  const defaultAuthorityId = nonempty(conf?.authorityId) ? conf.authorityId.trim() : null
  const federated = conf?.federatedHub === true
  const keyFor = (target) => roomKey(scopeOf(target, defaultAuthorityId))
  const hasFederatedScope = (scope) => nonempty(scope.authorityId) && nonempty(scope.tenantId) && nonempty(scope.driveId) && nonempty(scope.documentId) && Number.isSafeInteger(scope.generation)
  const projections = registryFor(documentProjections)
  // The host must also close grants across replicas when the deployed codecs disagree.
  const suspended = new Set()
  const live = new Map()
  const activeSequencers = new Set()
  const opening = new Set()
  const cold = new Map()
  let timer = null
  let polling = null
  let stopping = null
  let running = false

  async function session({ authorityId = defaultAuthorityId, tenantId = null, driveId = null, documentId, generation, doc, expected = null, onFailure = () => {}, traceparent = null, startedAtNs = null }) {
    // Release can finish after a replacement starts opening on this same worker.
    // A session-specific owner forces a new fence even after a release timeout.
    const owner = crypto.randomUUID()
    const address = { document_id: documentId, generation, owner_id: owner }
    let credentials = null
    let type = 'vaulter/rich-text'
    let initial = null
    let projection = null
    const sessionTraceparent = normalizeTraceparent(traceparent)
    let nextRenewal = performance.now() + RENEW_MS
    let closed = false
    let paused = false
    let background = 0
    async function inBackground(task) {
      if (closed || paused) return
      background++
      try {
        await task()
      } finally {
        background--
      }
    }
    const seq = createRoomSequencer({
      room: doc,
      generation,
      type: () => type,
      projection: () => projection,
      maxBytes: conf.maxDocumentBytes,
      onBypass: () => onFailure(refusal('journal_bypass')),
      onCatchUp,
      onCasAttempt,
      onBaseMovedRetry,
      load: async (afterSeq) => {
        if (credentials === null) {
          const acquired = await backend.acquireOwnership({ ...address, include_log: true }, backendOptions)
          if (!Number.isSafeInteger(acquired.owner_fence) || acquired.owner_fence < 1 || !acquired.log) throw refusal('invalid_lease')
          credentials = { ...address, owner_fence: acquired.owner_fence }
          if (expected?.type !== undefined && (expected.type !== acquired.log.type ||
              projections.resolve(expected) !== projections.resolve(acquired.log))) throw refusal('unknown_type')
          projection = projections.resolve(acquired.log)
          type = acquired.log.type
          initial = acquired.log
          nextRenewal = performance.now() + RENEW_MS
          return acquired.log
        }
        const lease = await backend.acquireOwnership({ ...credentials, include_log: true, after_seq: afterSeq }, backendOptions)
        if (lease.log.type !== type || projections.resolve(lease.log) !== projection) throw refusal('unknown_type')
        return lease.log
      },
      append: async (update) => {
        if (suspended.has(type)) throw refusal('projection_mismatch')
        const result = await backend.append({ ...update, generation, ownerId: owner, fence: credentials.owner_fence }, backendOptions)
        if (!result.ok) throw Object.assign(refusal(result.code ?? 'append_failed'), { status: result.status, replay: result.replay })
        if (result.ack.generation !== generation || result.ack.sha256 !== update.sha256) throw refusal('invalid_receipt')
        return result.ack
      },
    })
    activeSequencers.add(seq)
    const close = async () => {
      if (closed) return
      closed = true
      activeSequencers.delete(seq)
      seq.close()
      if (credentials !== null) {
        await backend.renewOwnership({ ...credentials, release: true }, backendOptions).catch(() => {})
      }
    }
    try {
      await seq.catchUp(-1, startedAtNs)
      const reserved = await backend.acquireOwnership({
        ...credentials, historical_client_ids: [...doc.store.clients.keys()].filter((id) => id !== 0),
        base_seq: seq.appliedSeq,
      }, backendOptions)
      const clientId = reserved.server_client_id
      if (!Number.isInteger(clientId) || clientId < 1 || clientId >= 0x80000000) throw refusal('invalid_lease')
      if (initial.checkpoint === null && seq.appliedSeq === 0) {
        if (suspended.has(type)) throw refusal('projection_mismatch')
        const seed = Buffer.from(buildSeed(initial, clientId, projections))
        if (seed.length > conf.maxDocumentBytes) throw refusal('document_too_large')
        const seedOptions = { ...backendOptions, traceparent: sessionTraceparent }
        onCasAttempt()
        const receipt = await backend.settleCommand({
          ...credentials, kind: 'seed', base_seq: 0, seed_state_version: initial.state_version,
          update: { update_id: crypto.randomUUID(), sha256: sha256Hex(seed), payload: seed.toString('base64') },
        }, seedOptions)
        await seq.catchUp()
        if (seq.appliedSeq < receipt.seq) throw refusal('log_gap')
      }
      return {
        authorityId, tenantId, driveId, documentId, generation, owner, fence: credentials.owner_fence, seq, onFailure, close,
        writesSuspended: () => suspended.has(type),
        pause() {
          if (background > 0 || seq.busy) return false
          paused = true
          return true
        },
        resume() { paused = false },
        poll() {
          return inBackground(async () => {
            if (nextRenewal <= performance.now()) {
              await backend.renewOwnership(credentials, backendOptions)
              nextRenewal = performance.now() + RENEW_MS
            }
            await seq.catchUp()
          })
        },
        process() {
          return inBackground(async () => {
            const { command } = await backend.nextCommand(credentials, backendOptions)
            if (command !== null) {
              const commandTraceparent = normalizeTraceparent(command?.traceparent ?? command?.tp)
              const run = () => seq.runCommand(command, clientId, type, (request) => {
                const settleTraceparent = commandTraceparent ? (activeTraceparent() ?? commandTraceparent) : null
                const settleOptions = { ...backendOptions, traceparent: settleTraceparent }
                return backend.settleCommand({ ...credentials, ...request }, settleOptions)
              })
              if (commandTraceparent) {
                await withTraceparent(commandTraceparent, run, 'hub.strict.command', { 'vaulter.collab.command_id': String(command.id ?? '') })
              } else {
                await withoutTraceContext(run)
              }
            }
          })
        },
        submitUpdate(update, principal) {
          return seq.submitUpdate({ ...update, subject: principal?.id })
        },
        recoverBranch({ baseSeq, envelopes }) {
          return seq.recoverBranch(envelopes, baseSeq, (payload) => {
            if (suspended.has(type)) throw refusal('projection_mismatch')
            // A raw branch batch has no host projection validation before persistence.
            if (projection) throw refusal('precondition_failed')
            return backend.recoverBranch({
              ...credentials,
              base_seq: payload.baseSeq,
              envelopes: payload.envelopes,
            }, backendOptions)
          })
        },
        serverWrite(change, request) {
          return seq.serverUpdate(change, clientId, async (update) => {
            if (suspended.has(type)) throw refusal('projection_mismatch')
            const result = await backend.append({
              ...request, ...update, generation, origin: 'server', ownerId: owner, fence: credentials.owner_fence,
            }, backendOptions)
            if (!result.ok) throw Object.assign(refusal(result.code ?? 'append_failed'), { status: result.status })
            if (result.ack.sha256 !== update.sha256 || result.ack.generation !== generation) throw refusal('invalid_receipt')
            return result.ack
          })
        },
      }
    } catch (error) {
      await close()
      throw error
    }
  }

  async function open(loaded, doc, { onFailure, traceparent = null, startedAtNs = null }) {
    if (!enabled) throw refusal('strict_hub_required')
    const scope = scopeOf(loaded, defaultAuthorityId)
    if (federated && !hasFederatedScope(scope)) throw refusal('incomplete_room_scope')
    const key = roomKey(scope)
    // Avoid waiting for our own lease when a duplicate open races the live document.
    if (opening.has(key) || live.has(key)) throw refusal('owner_busy')
    opening.add(key)
    let initialStartedNs = typeof startedAtNs === 'bigint' ? startedAtNs : null
    try {
      await cold.get(key)
      const deadline = performance.now() + TAKEOVER_MS
      for (;;) {
        try {
          const firstStartedNs = initialStartedNs
          initialStartedNs = null
          const entry = await session({
            authorityId: scope.authorityId,
            tenantId: scope.tenantId,
            driveId: scope.driveId,
            documentId: scope.documentId,
            generation: scope.generation,
            expected: loaded,
            doc,
            onFailure,
            traceparent,
            startedAtNs: firstStartedNs,
          })
          live.set(key, entry)
          return entry
        } catch (failure) {
          if (failure?.code !== 'owner_busy' || performance.now() >= deadline) throw failure
          await delay(500)
        }
      }
    } finally {
      opening.delete(key)
    }
  }

  async function close(entry) {
    const key = keyFor(entry)
    if (live.get(key) === entry) live.delete(key)
    await entry.close()
  }

  function fault(entry, failure) {
    // An old poll may finish after a replacement has opened under the same key.
    if (live.get(keyFor(entry)) !== entry) return
    if (['stale_owner', 'owner_busy', 'collaboration_epoch_mismatch', 'strict_profile_required', 'log_gap', 'journal_hash_mismatch', 'missing_dependencies', 'unknown_type', 'invalid_update'].includes(failure?.code)) {
      entry.onFailure(failure)
    } else {
      log.warn?.('Vaulter collaboration: strict journal polling failed', failure?.code ?? failure?.name)
    }
  }

  function work(target) {
    const scope = scopeOf(target, defaultAuthorityId)
    if (federated && !hasFederatedScope(scope)) {
      log.warn?.('Vaulter collaboration: ignoring background target without complete federated scope')
      return
    }
    const key = roomKey(scope)
    if (opening.has(key) || cold.has(key)) return
    const room = live.get(key)
    if (room) return room.process().catch((failure) => fault(room, failure))
    if (!canLoad()) return

    const run = (async () => {
      const doc = new Y.Doc()
      let entry
      try {
        entry = await session({
          authorityId: scope.authorityId,
          tenantId: scope.tenantId,
          driveId: scope.driveId,
          documentId: scope.documentId,
          generation: scope.generation,
          doc,
        })
        await entry.process()
      } catch (failure) {
        if (!['owner_busy', 'stale_owner', 'collaboration_epoch_mismatch', 'strict_profile_required', 'base_moved'].includes(failure?.code)) {
          log.warn?.('Vaulter collaboration: command preparation failed', failure?.code ?? failure?.name)
        }
      } finally {
        await entry?.close()
        doc.destroy()
        cold.delete(key)
      }
    })()
    cold.set(key, run)
    return run
  }

  function wake(traceparent = null) {
    if (!enabled || !running || polling) return polling
    const wakeTraceparent = normalizeTraceparent(traceparent) ?? activeTraceparent()
    const discover = () => backend.nextCommand({}, backendOptions)
    polling = (async () => {
      const active = [...live.values()].map(async (entry) => {
        try {
          await entry.poll()
        } catch (failure) {
          fault(entry, failure)
        }
      })
      try {
        const { targets } = await (wakeTraceparent
          ? withTraceparent(wakeTraceparent, discover, 'hub.strict.wake')
          : discover())
        await Promise.all(targets.map((target) => work(target)))
      } catch (failure) {
        log.warn?.('Vaulter collaboration: command discovery failed', failure?.code ?? failure?.name)
      } finally {
        await Promise.all(active)
        polling = null
      }
    })()
    return polling
  }

  return {
    open, close, wake,
    suspendWrites(type) {
      if (projections.hasType(type)) suspended.add(type)
    },
    lifecycle() {
      return {
        live: live.size, opening: opening.size, cold: cold.size,
        sequencers: activeSequencers.size, timers: Number(timer !== null),
      }
    },
    queueDepth() {
      let total = 0
      for (const seq of activeSequencers) {
        total += seq.queueDepth
      }
      return total
    },
    start() {
      if (enabled && !running) {
        running = true
        timer = setInterval(wake, TICK_MS)
        timer.unref?.()
      }
    },
    stop() {
      if (stopping) return stopping
      running = false
      clearInterval(timer)
      timer = null
      stopping = (async () => {
        await polling
        await Promise.allSettled([...live.values()].map(close))
      })().finally(() => { stopping = null })
      return stopping
    },
  }
}
