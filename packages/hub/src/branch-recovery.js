import * as Y from 'yjs'

const MAX_ENVELOPES = 128
const MAX_DECODED_BYTES = 8 * 1024 * 1024

/**
 * Apply a sequence of MG05 vector operations onto a block map copy without mutating the input.
 * Each op is:
 * - [id, 'insert', blockId, offset, text]
 * - [id, 'delete', blockId, offset, length]
 * - [id, 'replace', blockId, offset, length, replacement]
 * - [id, 'removeBlock', blockId]
 */
export function applyBlockOps(blocks, ops = []) {
  const next = { ...blocks }
  for (const op of ops) {
    const [, action, blockId, a, b, c] = op
    if (action === 'removeBlock') {
      delete next[blockId]
      continue
    }
    const current = next[blockId]
    if (typeof current !== 'string') continue
    if (action === 'insert') {
      next[blockId] = current.slice(0, a) + b + current.slice(a)
    } else if (action === 'delete') {
      next[blockId] = current.slice(0, a) + current.slice(a + b)
    } else if (action === 'replace') {
      next[blockId] = current.slice(0, a) + c + current.slice(a + b)
    }
  }
  return next
}

/**
 * Build a single shared binary Yjs checkpoint from plain blocks so B, L and R
 * originate from the exact same CRDT base rather than independent inserts.
 */
export function createSharedCheckpoint(blocks, clientId = 1) {
  const doc = new Y.Doc({ gc: false })
  doc.clientID = clientId
  try {
    const root = doc.getMap('blocks')
    doc.transact(() => {
      for (const [blockId, text] of Object.entries(blocks)) {
        const ytext = new Y.XmlText(text)
        root.set(blockId, ytext)
      }
    })
    return Y.encodeStateAsUpdate(doc)
  } finally {
    doc.destroy()
  }
}

/**
 * Clone a Yjs document from a shared binary checkpoint.
 */
export function cloneFromCheckpoint(checkpoint, clientId) {
  const doc = new Y.Doc({ gc: false })
  Y.applyUpdate(doc, checkpoint)
  if (Number.isInteger(clientId) && clientId > 0) {
    doc.clientID = clientId
  }
  return doc
}

/**
 * Validate a batch of envelopes before forwarding to the strict owner's recoverBranch endpoint.
 */
export function validateRecoveryEnvelopes({ envelopes, baseSeq, headSeq, maxEnvelopes = MAX_ENVELOPES, maxBytes = MAX_DECODED_BYTES }) {
  if (!Array.isArray(envelopes) || envelopes.length === 0) {
    return { ok: false, reason: 'empty_envelopes' }
  }
  if (envelopes.length > maxEnvelopes) {
    return { ok: false, reason: 'request_budget' }
  }
  if (!Number.isSafeInteger(baseSeq) || !Number.isSafeInteger(headSeq) || baseSeq !== headSeq) {
    return { ok: false, reason: 'base_moved' }
  }
  let totalBytes = 0
  for (const envelope of envelopes) {
    if (!envelope || typeof envelope.update_id !== 'string' || typeof envelope.payload !== 'string') {
      return { ok: false, reason: 'invalid_update' }
    }
    totalBytes += Buffer.byteLength(envelope.payload, 'base64')
    if (totalBytes > maxBytes) {
      return { ok: false, reason: 'request_budget' }
    }
  }
  return { ok: true, totalBytes }
}

/**
 * Evaluate conflicts between local remaining ops and remote ops relative to B'.
 */
function detectConflicts(baseBlocks, localOps, remoteOps) {
  const conflicts = []
  const localByBlock = new Map()
  const remoteByBlock = new Map()

  for (const op of localOps) {
    const blockId = op[2]
    if (!localByBlock.has(blockId)) localByBlock.set(blockId, [])
    localByBlock.get(blockId).push(op)
  }
  for (const op of remoteOps) {
    const blockId = op[2]
    if (!remoteByBlock.has(blockId)) remoteByBlock.set(blockId, [])
    remoteByBlock.get(blockId).push(op)
  }

  for (const [blockId, lOps] of localByBlock.entries()) {
    const rOps = remoteByBlock.get(blockId)
    if (!rOps || rOps.length === 0) continue

    const localRemoved = lOps.some((o) => o[1] === 'removeBlock')
    const remoteRemoved = rOps.some((o) => o[1] === 'removeBlock')
    if ((localRemoved && !remoteRemoved) || (!localRemoved && remoteRemoved)) {
      conflicts.push({ code: 'delete_edit', blockId })
      continue
    }

    for (const lo of lOps) {
      for (const ro of rOps) {
        if (lo[1] === 'insert' && ro[1] === 'insert' && lo[3] === ro[3] && lo[4] !== ro[4]) {
          conflicts.push({ code: 'same_gap', blockId, localAnchor: lo[3], remoteAnchor: ro[3] })
        }
      }
    }
  }

  return conflicts
}

function emptyResult(decision, reason, conflicts = [], losses = []) {
  return {
    decision,
    reason,
    appends: 0,
    snapshotWrites: 0,
    losses,
    conflicts,
  }
}

/**
 * Pure preview of merging a local offline branch L into remote state R from common base B.
 * Does not mutate `scenario.base`, `scenario.local`, or `scenario.remote`.
 */
export function previewBranchRecovery(scenario) {
  const { base, local, remote } = scenario ?? {}
  if (!base || !local || !remote) {
    return emptyResult('blocked', 'invalid_input')
  }

  // 1. Access checks before reading any content.
  if (remote.canRead === false || remote.revokeEditBeforeCommit === true) {
    return emptyResult('blocked', 'access_denied')
  }

  // 2. Missing dependencies check.
  if (Array.isArray(local.omitDependencies) && local.omitDependencies.length > 0) {
    return emptyResult('blocked', 'missing_dependencies')
  }

  // 3. Writer / clientId binding check.
  if (local.encodedWriter !== undefined && local.encodedWriter !== local.writer) {
    return emptyResult('blocked', 'client_id_conflict')
  }

  // 4. Receipt / confirmed prefix recovery.
  const receipts = remote.receipts ?? {}
  const wrongDigest = new Set(remote.wrongDigest ?? [])
  const localOps = Array.isArray(local.ops) ? local.ops : []
  const remoteOps = Array.isArray(remote.ops) ? remote.ops : []

  let confirmedPrefixLength = 0
  let sawGap = false
  for (let i = 0; i < localOps.length; i++) {
    const opId = localOps[i][0]
    if (Object.hasOwn(receipts, opId)) {
      if (wrongDigest.has(opId)) {
        return emptyResult('blocked', 'idempotency_conflict')
      }
      if (sawGap) {
        return emptyResult('blocked', 'prefix_gap')
      }
      confirmedPrefixLength++
    } else {
      sawGap = true
    }
  }

  if (localOps.length > 0 && confirmedPrefixLength === localOps.length) {
    return emptyResult('noop', 'already_committed')
  }

  const confirmedOps = localOps.slice(0, confirmedPrefixLength)
  const remainingOps = localOps.slice(confirmedPrefixLength)
  const remainingIds = remainingOps.map((op) => op[0])

  // 5. Restored generation check.
  if (remote.generation !== base.generation && remote.reason === 'restore') {
    return emptyResult('conflict', 'restored_generation', [{ code: 'restored_generation' }])
  }

  // 6. Buffered / unclear mode.
  if (remote.mode === 'buffered') {
    return emptyResult('conflict', 'checkpoint_required', [{ code: 'checkpoint_required' }])
  }

  // 7. Compute B' (base + confirmed prefix), then remote delta and remaining local ops.
  const bPrime = applyBlockOps(base.blocks ?? {}, confirmedOps)
  const confirmedSet = new Set(confirmedOps.map((op) => op[0]))
  const remoteOnlyOps = remoteOps.filter((op) => !confirmedSet.has(op[0]))

  const conflicts = detectConflicts(bPrime, remainingOps, remoteOnlyOps)
  if (conflicts.length > 0) {
    return emptyResult('conflict', conflicts[0].code, conflicts)
  }

  // 8. Writer changed (different active session).
  const writerChanged = remote.activeSession !== undefined && remote.activeSession !== local.session
  if (writerChanged && !remote.canReconstruct) {
    return emptyResult('blocked', 'client_id_conflict')
  }

  const afterRemote = applyBlockOps(bPrime, remoteOnlyOps)
  const merged = applyBlockOps(afterRemote, remainingOps)

  let reason = 'independent_blocks'
  if (writerChanged) {
    reason = 'writer_changed'
  } else if (confirmedPrefixLength > 0) {
    reason = 'prefix_confirmed'
  } else if (local.stateVectorUnchanged === true && remainingOps.every((op) => op[1] === 'delete')) {
    reason = 'delete_only'
  }

  const route = writerChanged ? 'command' : (remote.mode === 'snapshot' ? 'snapshot' : 'journal')

  return {
    decision: 'merge',
    reason,
    appends: route === 'snapshot' ? 0 : (route === 'command' ? 1 : remainingOps.length),
    snapshotWrites: route === 'snapshot' ? 1 : 0,
    losses: [],
    conflicts: [],
    candidate: {
      route,
      blocks: merged,
      remainingUpdateIds: route === 'command' ? [] : remainingIds,
    },
  }
}
