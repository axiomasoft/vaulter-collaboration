import { sha256Hex } from './sha256'

// Client side of protocol 2 (client ↔ hub, Hocuspocus stateless messages as JSON strings).
//
// Yjs updates carry no application id, so every LOCAL update of the document is wrapped in an
// envelope the hub can deduplicate and acknowledge once the backend committed it:
//
//   client → hub  {"t":"u","v":2,"g":G,"id":uuid,"h":sha256,"b":base64}
//   hub → client  {"t":"ack","id":uuid,"seq":n,"g":G}                 committed: nothing else is an ack
//                 {"t":"nack","id":uuid,"code":"…","retry":bool}
//                 {"t":"status","mode":"buffered|durable","writes":"open|stopped"}
//
// The queue below keeps every envelope until its ack, in order. A reconnect sends the unacknowledged
// ones again with the SAME ids (a new id would be saved twice); the sync messages of the provider
// never count as an ack. The queue is bounded: past `maxQueuedUpdates` / `maxQueuedBytes` it fails
// (the session turns to `error` and stops taking local edits) rather than growing without limit.

/** The client ↔ hub protocol version this client speaks. */
export const ENVELOPE_PROTOCOL = 2

export const DEFAULT_MAX_QUEUED_UPDATES = 1000
export const DEFAULT_MAX_QUEUED_BYTES = 8 * 1024 * 1024

/** A retryable nack is answered by sending the queue again after this delay, doubling to the cap. */
const RETRY_BASE_MS = 500
const RETRY_CAP_MS = 10_000

/** The slice of a `Y.Doc` the queue listens to. */
export interface UpdateSource {
  on: (event: 'update', handler: (update: Uint8Array, origin: unknown) => void) => void
  off: (event: 'update', handler: (update: Uint8Array, origin: unknown) => void) => void
}

/** Where the queue sends to: the live provider of the current session. */
export interface EnvelopeTransport {
  /** Send one stateless message (a JSON string) to the hub. */
  send: (message: string) => void
  /** The transaction origin the transport applies REMOTE changes with: such updates are not ours. */
  remoteOrigin?: unknown
  /** A viewer or an editor on an unsupported schema cannot queue or replay local changes. */
  readOnly?: boolean
}

/** Why the queue stopped taking edits. */
export type EnvelopeFailure =
  | { reason: 'overflow', limit: 'updates' | 'bytes' }
  | { reason: 'nack', id: string, code: string }

export interface EnvelopeQueueOptions {
  /** The document whose local updates are queued. */
  doc: UpdateSource
  /** The room's generation (`session.epoch`), sent as `g` on every envelope. */
  generation: number
  maxQueuedUpdates?: number
  maxQueuedBytes?: number
  /** Called after every change of the queue state (enqueue, ack, nack, failure, writes open/stopped). */
  onChange?: () => void
  /** Use UUIDv7 so a new ID can be distinguished from a pruned replay. */
  newId?: () => string
  /** The hex SHA-256 of an update (the built-in digest by default). */
  hash?: (update: Uint8Array) => string
  /** Run `callback` after `delayMs`; returns the canceller (timers by default). */
  schedule?: (callback: () => void, delayMs: number) => () => void
}

export interface EnvelopeReceipt {
  readonly id: string
  readonly seq: number
  readonly generation: number
  readonly sha256?: string
}

export interface EnvelopeQueue {
  readonly generation: number
  /** Envelopes without an ack. */
  readonly pendingCount: number
  readonly pendingBytes: number
  /** The ids of the unacknowledged envelopes, oldest first. */
  readonly pendingIds: readonly string[]
  /** An ack was received since the queue was created. */
  readonly acknowledged: boolean
  /** Latest committed backend receipt received by this queue. */
  readonly lastReceipt: EnvelopeReceipt | null
  /** Hub durability mode reported via `{"t":"status"}` frames. */
  readonly hubMode: 'buffered' | 'durable' | null
  /** Room profile from binding or status. A strict generation cannot downgrade. */
  readonly profile: 'standard' | 'strict' | null
  /** Why writes were stopped if `writesStopped` is true. */
  readonly stopReason: string | null
  /** Monotonic local edit counter for correlating acks and peer telemetry. */
  readonly localClock: number
  /** Highest contiguous local step durably persisted in the local DraftStore. */
  readonly durableThrough: number
  /** Record that a local step has been durably persisted in the local DraftStore. */
  markStepDurable: (step: number) => void
  /** The hub tells that it takes no writes right now (draining, backend unavailable, …). */
  readonly writesStopped: boolean
  /** Set once the queue cannot keep the edits safe; local edits are no longer queued. */
  readonly failure: EnvelopeFailure | null
  /** Point the queue at the current transport (null while there is none). It is not ready until `setReady(true)`. */
  bind: (transport: EnvelopeTransport | null) => void
  /** The transport is connected and in sync: every unacknowledged envelope is sent again, with its own id. */
  setReady: (ready: boolean) => void
  /** Feed a stateless message of the hub; true when it belonged to the envelope protocol. */
  receive: (message: string) => boolean
  /** Copy pending envelopes for recovery outside this generation. */
  snapshot: () => readonly string[]
  destroy: () => void
}

/** A version 4 UUID; `crypto.randomUUID` exists in secure contexts only, `getRandomValues` everywhere. */
export function uuidV4(): string {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** UUIDv7 keeps 74 random bits and the variant from v4. Its timestamp stays fixed across retries. */
function updateId(): string {
  const timestamp = Date.now().toString(16).padStart(12, '0')
  return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${uuidV4().slice(15)}`
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }

  return btoa(binary)
}

export function fromBase64(base64: string): Uint8Array {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index)
  }

  return out
}

function timers(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs)

  return () => clearTimeout(handle)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/i

// Compare the Hub's canonical hex with provider-supplied values without changing a replay.
function matchesDigest(original: string, value: unknown): boolean {
  return original === value || (typeof value === 'string' && SHA256.test(original) && SHA256.test(value)
    && original.toLowerCase() === value.toLowerCase())
}

export function strictWriterId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0x80000000 && value <= 0xffffffff
}

interface QueuedUpdate {
  seq: number
  id: string
  hash: string
  base64: string
  size: number
  /** The hub refused it for good: it is kept (it is not saved) but never sent again. */
  rejected: boolean
}

export function createEnvelopeQueue(options: EnvelopeQueueOptions): EnvelopeQueue {
  const maxUpdates = options.maxQueuedUpdates ?? DEFAULT_MAX_QUEUED_UPDATES
  const maxBytes = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES
  const newId = options.newId ?? updateId
  const digest = options.hash ?? sha256Hex
  const schedule = options.schedule ?? timers

  const queue: QueuedUpdate[] = []
  let bytes = 0
  let transport: EnvelopeTransport | null = null
  let ready = false
  let writesStopped = false
  let acknowledged = false
  let lastReceipt: EnvelopeReceipt | null = null
  let hubMode: 'buffered' | 'durable' | null = null
  let profile: 'standard' | 'strict' | null = null
  let stopReason: string | null = null
  let localClock = 0
  const durableSteps = new Set<number>()
  let failure: EnvelopeFailure | null = null
  let attempt = 0
  let cancelRetry: (() => void) | null = null
  let destroyed = false

  function envelope(entry: QueuedUpdate): string {
    return JSON.stringify({
      t: 'u', v: ENVELOPE_PROTOCOL, g: options.generation, id: entry.id, h: entry.hash, b: entry.base64,
    })
  }

  function send(entry: QueuedUpdate): void {
    if (transport === null || transport.readOnly || !ready || writesStopped || entry.rejected) {
      return
    }
    try {
      transport.send(envelope(entry))
    } catch {
      // The socket is gone: the next ready transition sends the queue again.
    }
  }

  function sendAll(): void {
    for (const entry of [...queue]) {
      send(entry)
    }
  }

  function stopRetry(): void {
    cancelRetry?.()
    cancelRetry = null
  }

  function retryLater(): void {
    if (cancelRetry !== null || destroyed) {
      return
    }
    const delay = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt)
    attempt += 1
    cancelRetry = schedule(() => {
      cancelRetry = null
      sendAll()
    }, delay)
  }

  function changed(): void {
    options.onChange?.()
  }

  function onUpdate(update: Uint8Array, origin: unknown): void {
    if (destroyed || transport?.readOnly || failure !== null || update.byteLength === 0) {
      return
    }
    // A change the transport applied from the hub is the hub's already.
    if (transport?.remoteOrigin !== undefined && origin === transport.remoteOrigin) {
      return
    }

    const overflow = queue.length + 1 > maxUpdates ? 'updates' : (bytes + update.byteLength > maxBytes ? 'bytes' : null)
    if (overflow !== null) {
      failure = { reason: 'overflow', limit: overflow }
      stopRetry()
      changed()

      return
    }

    localClock += 1
    const entry: QueuedUpdate = {
      seq: localClock, id: newId(), hash: digest(update), base64: toBase64(update), size: update.byteLength, rejected: false,
    }
    queue.push(entry)
    bytes += entry.size
    send(entry)
    changed()
  }

  function indexOfUpdate(id: unknown): number {
    const exact = queue.findIndex(entry => entry.id === id)
    if (exact !== -1 || typeof id !== 'string' || !UUID.test(id)) return exact
    const key = id.toLowerCase()
    return queue.findIndex(entry => entry.id.toLowerCase() === key && UUID.test(entry.id))
  }

  function onAck(message: Record<string, unknown>): void {
    // An ack of another generation is not ours; one for an id already removed is a duplicate.
    if (message.g !== options.generation || typeof message.seq !== 'number'
      || !Number.isSafeInteger(message.seq) || message.seq < 1) {
      return
    }
    const index = indexOfUpdate(message.id)
    if (index < 0) {
      return
    }
    const target = queue[index]
    // Standard Hubs can omit the digest. A supplied one must identify these exact bytes.
    if ((profile === 'strict' || message.h !== undefined) && !matchesDigest(target.hash, message.h)) return
    lastReceipt = Object.freeze({
      id: target.id,
      seq: message.seq,
      generation: options.generation,
      sha256: target.hash,
    })
    bytes -= target.size
    queue.splice(index, 1)
    acknowledged = true
    attempt = 0
    if (queue.length === 0) {
      stopRetry()
    }
    changed()
  }

  function onNack(message: Record<string, unknown>): void {
    const entry = queue[indexOfUpdate(message.id)]
    if (entry === undefined) {
      return
    }
    if (message.retry === true) {
      retryLater()

      return
    }
    entry.rejected = true
    failure ??= { reason: 'nack', id: entry.id, code: typeof message.code === 'string' ? message.code : 'unknown' }
    changed()
  }

  function onStatus(message: Record<string, unknown>): void {
    let updated = false
    if ((message.mode === 'buffered' || message.mode === 'durable') && message.mode !== hubMode) {
      hubMode = message.mode
      updated = true
    }
    if (profile !== 'strict' && (message.profile === 'standard' || message.profile === 'strict') && message.profile !== profile) {
      profile = message.profile
      updated = true
    }
    const nextReason = message.writes === 'stopped' && typeof message.reason === 'string'
      ? message.reason
      : (message.writes === 'open' ? null : stopReason)
    if (nextReason !== stopReason) {
      stopReason = nextReason
      updated = true
    }

    if (message.writes === 'stopped' && !writesStopped) {
      writesStopped = true
      changed()
    } else if (message.writes === 'open' && writesStopped) {
      writesStopped = false
      stopRetry()
      sendAll()
      changed()
    } else if (updated) {
      changed()
    }
  }

  const handler = (update: Uint8Array, origin: unknown): void => onUpdate(update, origin)
  options.doc.on('update', handler)

  return {
    generation: options.generation,
    get pendingCount() { return queue.length },
    get pendingBytes() { return bytes },
    get pendingIds() { return queue.map((entry) => entry.id) },
    get acknowledged() { return acknowledged },
    get lastReceipt() { return lastReceipt },
    get hubMode() { return hubMode },
    get profile() { return profile },
    get stopReason() { return stopReason },
    get localClock() { return localClock },
    get durableThrough() {
      let cursor = 0
      while (cursor < localClock && durableSteps.has(cursor + 1)) {
        cursor += 1
      }
      return cursor
    },
    markStepDurable(step) {
      if (Number.isSafeInteger(step) && step >= 1 && step <= localClock) {
        durableSteps.add(step)
        changed()
      }
    },
    get writesStopped() { return writesStopped },
    get failure() { return failure },
    bind(next) {
      transport = next
      ready = false
      if (next === null) {
        stopRetry()
      }
    },
    setReady(value) {
      ready = value
      stopRetry()
      if (value) {
        sendAll()
      }
    },
    receive(message) {
      let parsed: unknown
      try {
        parsed = JSON.parse(message)
      } catch {
        return false
      }
      if (typeof parsed !== 'object' || parsed === null) {
        return false
      }
      const fields = parsed as Record<string, unknown>
      if (fields.t === 'ack') {
        onAck(fields)
      } else if (fields.t === 'nack') {
        onNack(fields)
      } else if (fields.t === 'binding' && fields.profile === 'strict' && strictWriterId(fields.client_id)) {
        if (profile !== 'strict') {
          profile = 'strict'
          changed()
        }
      } else if (fields.t === 'status') {
        onStatus(fields)
      } else {
        return false
      }

      return true
    },
    snapshot: () => Object.freeze(queue.map(envelope)),
    destroy() {
      destroyed = true
      stopRetry()
      options.doc.off('update', handler)
      queue.length = 0
      bytes = 0
      transport = null
      ready = false
    },
  }
}
