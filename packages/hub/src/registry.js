import crypto from 'node:crypto'
import { decodeTokenClaims } from './tokens.js'

// The hub's registry of live connections (revocation): one entry per connection that got in,
// keyed by the connection and indexed by document_id, subject, jti and drive_id, so a control
// message for a drive reaches exactly the connections of that drive (a global one every
// connection), and a recheck answer finds its connection by the hub's own id.
//
// An entry holds the connection's context — the object onAuthenticate returned, shared with
// Hocuspocus and the persistence — so a renewed token is seen everywhere at once; `access` is what
// the backend last said the connection may do: write, read (read-only) or none (closed).
//
// The registry also counts control messages, so a connection that authenticated while a control
// message for its drive went by (its rights were checked before the change, but it was not
// registered yet when the recheck was made) is rechecked once it registers. This module imports
// nothing heavy, so it is tested on its own.

export const ACCESS = Object.freeze({ WRITE: 'write', READ: 'read', NONE: 'none' })

function stringClaim(value) {
  if (typeof value === 'string' && value !== '') {
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }

  return null
}

/**
 * The parts of a room name "<prefix>.<driveId>.<nodeId>.<epoch>" (the prefix may hold dots itself);
 * nulls when it has another shape.
 */
export function roomParts(documentName) {
  const parts = String(documentName ?? '').split('.')

  if (parts.length < 4) {
    return { driveId: null, documentId: null }
  }

  return { driveId: parts[parts.length - 3] || null, documentId: parts[parts.length - 2] || null }
}

/**
 * What the registry knows of a connection from its context and room: the token's claims
 * (drive_id, document_id, sub, jti, scope) — the backend accepted the token, so they are its
 * room's — and the room name where a claim is missing. `scope` is the authority the connection was
 * admitted with: write for a writer token (mode rw), read otherwise.
 */
export function sessionOf(context, documentName) {
  const claims = decodeTokenClaims(context?.token) ?? {}
  const room = roomParts(documentName)

  return {
    tenantId: stringClaim(claims.tenant),
    driveId: stringClaim(claims.drive_id) ?? room.driveId,
    documentId: stringClaim(claims.document_id) ?? room.documentId,
    subjectType: stringClaim(claims.sub_type),
    subject: stringClaim(claims.sub) ?? stringClaim(context?.userId),
    jti: stringClaim(claims.jti),
    scope: context?.mode === 'rw' ? ACCESS.WRITE : ACCESS.READ,
    permissionsVersion: context?.permissionsVersion ?? claims.permissions_version ?? null,
  }
}

function addTo(index, key, entry) {
  if (key === null || key === undefined) {
    return
  }

  if (!index.has(key)) {
    index.set(key, new Set())
  }

  index.get(key).add(entry)
}

function removeFrom(index, key, entry) {
  const set = index.get(key)

  if (!set) {
    return
  }

  set.delete(entry)

  if (set.size === 0) {
    index.delete(key)
  }
}

/** `id()` names a new entry (the id a recheck call carries); injectable for tests. */
export function createRegistry({ id = () => crypto.randomUUID() } = {}) {
  /** connection → entry. */
  const entries = new Map()
  const byId = new Map()
  const byDrive = new Map()
  const byDocument = new Map()
  const bySubject = new Map()
  const byJti = new Map()
  /** Control messages seen: their count, and the count when the last one for a drive (or a global one) came. */
  let controlSeq = 0
  let globalControlAt = 0
  const driveControlAt = new Map()
  const nodeControlAt = new Map()
  const subjectControlAt = new Map()
  const seenVersions = {
    global: 0,
    drive: new Map(),
    node: new Map(),
    subject: new Map(),
  }

  function index(entry) {
    addTo(byDrive, entry.driveId, entry)
    addTo(byDocument, entry.documentId, entry)
    addTo(bySubject, entry.subject, entry)
    addTo(byJti, entry.jti, entry)
  }

  function unindex(entry) {
    removeFrom(byDrive, entry.driveId, entry)
    removeFrom(byDocument, entry.documentId, entry)
    removeFrom(bySubject, entry.subject, entry)
    removeFrom(byJti, entry.jti, entry)
  }

  /**
   * Register a live connection: `context` is its onAuthenticate context, `documentName` its room.
   * Registering a connection again returns its entry unchanged.
   */
  function register({ connection, context, documentName }) {
    const known = entries.get(connection)

    if (known) {
      return known
    }

    const session = sessionOf(context, documentName)
    const entry = {
      id: id(),
      connection,
      context,
      documentName,
      ...session,
      access: session.scope,
      /** The close a connection whose access is none was (or must be) closed with. */
      close: null,
    }

    entries.set(connection, entry)
    byId.set(entry.id, entry)
    index(entry)

    return entry
  }

  /** Forget a closed connection; returns its entry (null when it was not registered). */
  function unregister(connection) {
    const entry = entries.get(connection)

    if (!entry) {
      return null
    }

    entries.delete(connection)
    byId.delete(entry.id)
    unindex(entry)

    return entry
  }

  /** A renewed token: its jti (and the claims it names) are indexed again. */
  function renewed(entry) {
    if (!byId.has(entry.id)) {
      return
    }

    unindex(entry)
    const session = sessionOf(entry.context, entry.documentName)
    entry.jti = session.jti
    entry.driveId = session.driveId ?? entry.driveId
    entry.documentId = session.documentId ?? entry.documentId
    entry.subjectType = session.subjectType ?? entry.subjectType
    entry.subject = session.subject ?? entry.subject
    index(entry)
  }

  /** The entries a control message for `driveId` concerns: those of the drive, every entry for null (global). */
  function forDrive(driveId) {
    if (driveId === null || driveId === undefined) {
      return [...entries.values()]
    }

    return [...(byDrive.get(String(driveId)) ?? [])]
  }

  /** The current control count: onAuthenticate remembers it before it asks the backend. */
  function mark() {
    return controlSeq
  }

  /** A control message for `driveId` (null: global) or structured vector scope came. */
  function noteControl(driveId, meta = {}) {
    controlSeq += 1
    const target = driveId && typeof driveId === 'object' ? driveId : null
    const drive = target ? (target.drive_id ?? target.driveId ?? null) : driveId
    const node = target ? (target.node_id ?? target.nodeId ?? null) : (meta?.nodeId ?? meta?.node_id ?? null)
    const subjectType = target ? (target.subject_type ?? target.subjectType ?? null) : (meta?.subjectType ?? meta?.subject_type ?? null)
    const subjectId = target ? (target.subject_id ?? target.subjectId ?? null) : (meta?.subjectId ?? meta?.subject_id ?? null)
    const scope = target ? (target.scope ?? null) : (meta?.scope ?? null)
    const pv = target ? (target.permissions_version ?? target.permissionsVersion ?? null) : (meta?.permissionsVersion ?? meta?.permissions_version ?? null)

    if (scope === 'global' || ((drive === null || drive === undefined) && (node === null || node === undefined) && (subjectId === null || subjectId === undefined))) {
      globalControlAt = controlSeq
      if (Number.isInteger(pv) && pv >= 0) {
        seenVersions.global = Math.max(seenVersions.global, pv)
      }
    }
    if (drive !== null && drive !== undefined && drive !== '') {
      driveControlAt.set(String(drive), controlSeq)
      if (Number.isInteger(pv) && pv >= 0) {
        seenVersions.drive.set(String(drive), Math.max(seenVersions.drive.get(String(drive)) ?? 0, pv))
      }
    }
    if (node !== null && node !== undefined && node !== '') {
      nodeControlAt.set(String(node), controlSeq)
    }
    if (subjectId !== null && subjectId !== undefined && subjectId !== '') {
      subjectControlAt.set(String(subjectId), controlSeq)
      if (subjectType !== null && subjectType !== undefined && subjectType !== '') {
        subjectControlAt.set(`${subjectType}:${String(subjectId)}`, controlSeq)
      }
    }
    if (pv && typeof pv === 'object') {
      if (Number.isInteger(pv.global) && pv.global >= 0) {
        seenVersions.global = Math.max(seenVersions.global, pv.global)
      }
      if (drive !== null && drive !== undefined && Number.isInteger(pv.drive) && pv.drive >= 0) {
        seenVersions.drive.set(String(drive), Math.max(seenVersions.drive.get(String(drive)) ?? 0, pv.drive))
      }
      if (node !== null && node !== undefined && Number.isInteger(pv.node) && pv.node >= 0) {
        seenVersions.node.set(String(node), Math.max(seenVersions.node.get(String(node)) ?? 0, pv.node))
      }
      if (subjectId !== null && subjectId !== undefined && Number.isInteger(pv.subject) && pv.subject >= 0) {
        const subKey = subjectType ? `${subjectType}:${String(subjectId)}` : String(subjectId)
        seenVersions.subject.set(subKey, Math.max(seenVersions.subject.get(subKey) ?? 0, pv.subject))
      }
    }

    return controlSeq
  }

  function versionStale(session) {
    const pv = session?.permissionsVersion
    if (!pv || typeof pv !== 'object') {
      return false
    }
    const driveId = session.driveId === null || session.driveId === undefined ? null : String(session.driveId)
    const nodeId = session.documentId === null || session.documentId === undefined ? null : String(session.documentId)
    const subKey = session.subjectType && session.subject ? `${session.subjectType}:${session.subject}` : (session.subject ?? null)

    return (Number.isInteger(pv.global) && pv.global < seenVersions.global)
      || (driveId !== null && Number.isInteger(pv.drive) && pv.drive < (seenVersions.drive.get(driveId) ?? 0))
      || (nodeId !== null && Number.isInteger(pv.node) && pv.node < (seenVersions.node.get(nodeId) ?? 0))
      || (subKey !== null && Number.isInteger(pv.subject) && pv.subject < (seenVersions.subject.get(subKey) ?? 0))
  }

  /** Whether a control message for `driveId` (or 4-vector session target) came after `since` (a mark()). */
  function controlledSince(target, since) {
    if (!Number.isInteger(since)) {
      return false
    }

    if (target !== null && typeof target === 'object') {
      const driveId = target.driveId ?? target.drive_id ?? null
      const nodeId = target.documentId ?? target.document_id ?? target.nodeId ?? target.node_id ?? null
      const subjectType = target.subjectType ?? target.subject_type ?? null
      const subjectId = target.subject ?? target.subjectId ?? target.subject_id ?? null
      const subTypedKey = subjectType && subjectId ? `${subjectType}:${String(subjectId)}` : null

      return globalControlAt > since
        || (driveId !== null && driveId !== undefined && (driveControlAt.get(String(driveId)) ?? 0) > since)
        || (nodeId !== null && nodeId !== undefined && (nodeControlAt.get(String(nodeId)) ?? 0) > since)
        || (subjectId !== null && subjectId !== undefined && ((subjectControlAt.get(String(subjectId)) ?? 0) > since
          || (subTypedKey !== null && (subjectControlAt.get(subTypedKey) ?? 0) > since)))
    }

    return globalControlAt > since || (target !== null && target !== undefined && (driveControlAt.get(String(target)) ?? 0) > since)
  }

  /** Post-load check across all 4 permission vectors and control mark since `onAuthenticate`. */
  function afterLoadDocument({ connection = null, context = null, documentName = '' } = {}) {
    const entry = connection ? (entries.get(connection) ?? null) : null
    const session = entry ?? (context || documentName ? sessionOf(context, documentName) : null)
    if (!session) {
      return { stale: false, entry: null, session: null }
    }
    const since = context?.controlMark ?? entry?.context?.controlMark
    const stale = controlledSince(session, since) || versionStale(session)

    return { stale, entry, session }
  }

  /** Open connections whose authority ended: revoked (access none) or past their token's exp. */
  function revokedStillConnected(nowMs) {
    let count = 0

    for (const entry of entries.values()) {
      const exp = entry.context?.exp

      if (entry.access === ACCESS.NONE || (typeof exp === 'number' && exp * 1000 <= nowMs)) {
        count += 1
      }
    }

    return count
  }

  /**
   * The entry of a closed connection as Hocuspocus' onDisconnect names it: by the connection, else
   * by its context (one object per connection), else by its socket and room.
   */
  function find({ connection, context, socketId, documentName } = {}) {
    if (connection && entries.has(connection)) {
      return entries.get(connection)
    }

    for (const entry of entries.values()) {
      if (context && entry.context === context) {
        return entry
      }
    }

    if (socketId === undefined || socketId === null) {
      return null
    }

    for (const entry of entries.values()) {
      if (entry.connection?.socketId === socketId && (documentName === undefined || entry.documentName === documentName)) {
        return entry
      }
    }

    return null
  }

  return {
    register,
    unregister,
    renewed,
    find,
    get: (connection) => entries.get(connection) ?? null,
    getById: (entryId) => byId.get(entryId) ?? null,
    forDrive,
    forDocument: (documentId) => [...(byDocument.get(String(documentId)) ?? [])],
    forSubject: (subject) => [...(bySubject.get(String(subject)) ?? [])],
    forJti: (jti) => [...(byJti.get(String(jti)) ?? [])],
    all: () => [...entries.values()],
    size: () => entries.size,
    mark,
    noteControl,
    controlledSince,
    afterLoadDocument,
    revokedStillConnected,
  }
}
