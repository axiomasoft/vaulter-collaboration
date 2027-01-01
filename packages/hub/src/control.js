import crypto from 'node:crypto'
import pg from 'pg'
import { signV2 } from './signature.js'

// The hub's control channel (revocation): the backend's control consumer publishes
// `{v: 1, drive_id|null, scope, permissions_version, at}` after a change of effective permissions
// commits, and the hub rechecks the affected connections (src/revocation.js). Transports,
// as the backend's `vaulter-collaboration.control.transport` chooses:
//   - redis: the hub SUBSCRIBEs to `vaulter:collab:control` on VAULTER_COLLAB_CONTROL_REDIS_URL
//     (default VAULTER_COLLAB_REDIS_URL) — Redis is trusted infrastructure, as for document sync;
//   - postgres: the hub LISTENs on vaulter_collab_control on VAULTER_COLLAB_CONTROL_POSTGRES_URL;
//     each notification carries the same signed body as HTTP, since PostgreSQL channels have no ACL;
//   - http: POST /control on the management listener (src/management.js), signed as the hub signs
//     its own calls. X-Vaulter-Collab-Signature-V2 takes precedence over v1 whenever present.
//     A request without a valid signature,
//     with a timestamp outside VAULTER_COLLAB_CONTROL_TOLERANCE_SECONDS or a signature already seen
//     changes nothing (401); a signed message the hub cannot read is answered 422.
// A message only tells the hub to ask: what a connection may do is the backend's answer to the
// recheck, never the message's.

export const CONTROL_CHANNEL = 'vaulter:collab:control'
export const POSTGRES_CONTROL_CHANNEL = 'vaulter_collab_control'

/** The control message format this hub reads. */
export const CONTROL_VERSION = 1

/** The longest control request body the hub reads (a control message is ~150 bytes). */
export const MAX_CONTROL_BYTES = 16 * 1024

/** Default tolerance of the signature timestamp, as the backend's hub.timestamp_tolerance. */
export const CONTROL_TOLERANCE_SECONDS = 300

export const TIMESTAMP_HEADER = 'x-vaulter-collab-timestamp'
export const SIGNATURE_HEADER = 'x-vaulter-collab-signature'
export const SIGNATURE_V2_HEADER = 'x-vaulter-collab-signature-v2'

const SCOPES = Object.freeze(['node', 'subtree', 'drive', 'global'])
const HEX64 = /^[0-9a-f]{64}$/i

/** The signature of a control body, as the backend computes it (hex HMAC-SHA256 of "{ts}.{body}"). */
export function signControl(rawBody, secret, timestamp) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')
}

function header(headers, name) {
  const value = typeof headers?.get === 'function' ? (headers.get(name) ?? undefined) : headers?.[name]

  if (Array.isArray(value)) return value.length === 1 ? value[0] : null
  return value
}

/**
 * Whether a control request is signed by the backend: `{ ok: true }` or `{ ok: false, reason }`
 * (no_secret, missing, timestamp, signature).
 */
export function verifyControlSignature({
  rawBody, timestamp, signature, signatureV2, method = 'POST', path = '/control', bearer = '',
  secret, nowSeconds, toleranceSeconds = CONTROL_TOLERANCE_SECONDS,
}) {
  const presented = signatureV2 === undefined ? signature : signatureV2
  if (typeof secret !== 'string' || secret === '') {
    return { ok: false, reason: 'no_secret' }
  }
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp.trim()) || typeof presented !== 'string' || !HEX64.test(presented.trim())) {
    return { ok: false, reason: 'missing' }
  }

  const at = Number.parseInt(timestamp.trim(), 10)

  if (Math.abs(nowSeconds - at) > toleranceSeconds) {
    return { ok: false, reason: 'timestamp' }
  }

  const digest = signatureV2 === undefined
    ? signControl(rawBody, secret, at)
    : signV2({ rawBody, secret, timestamp: at, direction: 'php-to-hub', method, path, bearer })
  const expected = Buffer.from(digest, 'hex')
  const given = Buffer.from(presented.trim(), 'hex')

  return given.length === expected.length && crypto.timingSafeEqual(given, expected)
    ? { ok: true }
    : { ok: false, reason: 'signature' }
}

/**
 * A control message from its raw text: `{ ok: true, message }` with drive_id a string or null and
 * scope one of node|subtree|drive|global, or `{ ok: false, reason }`.
 */
export function parseControlMessage(raw) {
  let message

  try {
    message = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw ?? '').toString('utf8'))
  } catch {
    return { ok: false, reason: 'not_json' }
  }

  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return { ok: false, reason: 'not_an_object' }
  }
  if (message.v !== CONTROL_VERSION) {
    return { ok: false, reason: 'version' }
  }

  if (message.type === 'wakeup') {
    if (typeof message.document_id !== 'string' || message.document_id.length > 64 || message.document_id === ''
      || !Number.isSafeInteger(message.generation) || message.generation < 0
      || !Number.isSafeInteger(message.position) || message.position < 0) {
      return { ok: false, reason: 'wakeup' }
    }
    return { ok: true, message: { type: 'wakeup', document_id: message.document_id, generation: message.generation, position: message.position } }
  }
  if (message.type === 'generation_reset') {
    if (typeof message.document_id !== 'string' || message.document_id.length > 64 || message.document_id === ''
      || !Number.isSafeInteger(message.generation) || message.generation < 0) {
      return { ok: false, reason: 'generation_reset' }
    }
    return { ok: true, message: { type: 'generation_reset', document_id: message.document_id, generation: message.generation } }
  }
  if (message.type === 'compaction_wakeup') {
    if (message.document_id !== undefined && message.document_id !== null
      && (typeof message.document_id !== 'string' || message.document_id.length > 64 || message.document_id === '')) {
      return { ok: false, reason: 'compaction_wakeup' }
    }
    return {
      ok: true,
      message: {
        type: 'compaction_wakeup',
        ...(typeof message.document_id === 'string' ? { document_id: message.document_id } : {}),
      },
    }
  }
  if (message.type === 'epoch_bump_4409' || message.type === 'handoff_request') {
    if (typeof message.room !== 'string' || message.room.length > 255 || message.room === ''
      || (message.type === 'handoff_request' && (!Number.isSafeInteger(message.owner_fence) || message.owner_fence < 1))) {
      return { ok: false, reason: 'room_control' }
    }
    return { ok: true, message: { type: message.type, room: message.room, owner_fence: message.owner_fence } }
  }
  if (message.type !== undefined && message.type !== 'revoke_subject') return { ok: false, reason: 'type' }

  const driveId = message.drive_id

  if (driveId !== null && driveId !== undefined && !(typeof driveId === 'string' && driveId !== '' && driveId.length <= 191)
    && !(Number.isInteger(driveId) && driveId >= 0)) {
    return { ok: false, reason: 'drive_id' }
  }

  const scope = message.scope === undefined ? (driveId === null || driveId === undefined ? 'global' : 'drive') : message.scope

  if (!SCOPES.includes(scope)) {
    return { ok: false, reason: 'scope' }
  }
  const pv = message.permissions_version
  const validPvVector = pv !== null && typeof pv === 'object' && !Array.isArray(pv)
    && ['drive', 'node', 'subject', 'global'].every((k) => Number.isInteger(pv[k]) && pv[k] >= 0)
  if (pv !== undefined && !(Number.isInteger(pv) && pv >= 0) && !validPvVector) {
    return { ok: false, reason: 'permissions_version' }
  }
  const nodeId = message.node_id
  if (nodeId !== undefined && nodeId !== null && !(typeof nodeId === 'string' && nodeId.length >= 1 && nodeId.length <= 191)) {
    return { ok: false, reason: 'node_id' }
  }

  const hasSubject = message.subject_id !== undefined || message.subject_type !== undefined
  const validSubject = typeof message.subject_id === 'string' && message.subject_id.length >= 1 && message.subject_id.length <= 191
    && typeof message.subject_type === 'string' && message.subject_type.length >= 1 && message.subject_type.length <= 64
  if ((message.type === 'revoke_subject' || hasSubject) && !validSubject) {
    return { ok: false, reason: 'subject' }
  }

  return {
    ok: true,
    message: {
      v: CONTROL_VERSION,
      drive_id: driveId === null || driveId === undefined ? null : String(driveId),
      scope,
      permissions_version: pv ?? null,
      at: typeof message.at === 'string' ? message.at : null,
      ...(typeof nodeId === 'string' && nodeId !== '' ? { node_id: nodeId } : {}),
      ...(message.type === 'revoke_subject' ? { type: message.type } : {}),
      ...(validSubject ? { subject_id: message.subject_id, subject_type: message.subject_type } : {}),
    },
  }
}

/**
 * The control channel of one hub process. `revocation.control(message, source)` applies a message;
 * `conf` names the webhook secret, the tolerance and the Redis URL; `redisFactory(url)` makes the
 * subscriber client (ioredis by default); `clock` is injectable. Signatures already seen are kept
 * for the tolerance window, so a replayed request changes nothing.
 */
export function createControlChannel({
  revocation, rooms, verifyCommand, wakeCompaction, conf = {}, log = console, clock = Date.now,
  redisFactory = null, postgresFactory = (options) => new pg.Client(options), maxSeen = 10_000,
} = {}) {
  const toleranceSeconds = Number.isInteger(conf.controlToleranceSeconds) && conf.controlToleranceSeconds > 0
    ? conf.controlToleranceSeconds
    : CONTROL_TOLERANCE_SECONDS
  /** signature → the time (ms) it stops mattering. */
  const seen = new Map()
  const stats = { accepted: 0, unauthorized: 0, invalid: 0, replayed: 0 }
  let subscriber = null
  let postgres = null
  let postgresReady = false
  let listenRetry = null

  function forget(nowMs) {
    for (const [signature, until] of seen) {
      if (until > nowMs && seen.size <= maxSeen) {
        break
      }

      seen.delete(signature)
    }
  }

  function dispatch(message, source) {
    stats.accepted += 1
    Promise.resolve()
      .then(() => {
        if (message.type === undefined || message.type === 'revoke_subject') {
          return revocation.control(message, source)
        }
        if (message.type === 'compaction_wakeup') {
          return wakeCompaction?.(message)
        }

        return rooms?.(message)
      })
      .catch((error) => log.error?.(`Vaulter collab hub: a control message could not be applied: ${error?.message ?? error}`))
  }

  function verifyRequest({ headers, rawBody, method, path }, nowMs) {
    const authorization = header(headers, 'authorization')
    const bearer = typeof authorization === 'string' ? /^Bearer +(.+)$/i.exec(authorization)?.[1] : undefined
    return verifyControlSignature({
      rawBody, method, path, bearer,
      timestamp: header(headers, TIMESTAMP_HEADER),
      signature: header(headers, SIGNATURE_HEADER),
      signatureV2: header(headers, SIGNATURE_V2_HEADER),
      secret: conf.webhookSecret,
      nowSeconds: Math.floor(nowMs / 1000),
      toleranceSeconds,
    })
  }

  /**
   * POST /control: `{ status, body }`. 401 without a valid signature (nothing changes), 409 for a
   * replayed one, 422 for a message the hub cannot read, 202 once the recheck is under way.
   */
  function receiveHttp({ headers, rawBody, method = 'POST', path = '/control' }, source = 'http') {
    const nowMs = clock()
    const body = rawBody ?? ''
    const verified = verifyRequest({ headers, rawBody: body, method, path }, nowMs)

    if (!verified.ok) {
      stats.unauthorized += 1
      log.warn?.(`Vaulter collab hub: a control request was refused (${verified.reason})`)

      return { status: 401, body: { status: 'unauthorized' } }
    }

    forget(nowMs)
    // Use the same replay key even when v1 is omitted or stripped.
    const key = signControl(body, conf.webhookSecret, Number(header(headers, TIMESTAMP_HEADER)))

    if (seen.has(key)) {
      stats.replayed += 1

      return { status: 409, body: { status: 'replayed' } }
    }

    seen.set(key, nowMs + toleranceSeconds * 2000)
    const parsed = parseControlMessage(body)

    if (!parsed.ok) {
      stats.invalid += 1

      return { status: 422, body: { status: 'invalid', reason: parsed.reason } }
    }

    dispatch(parsed.message, source)

    return { status: 202, body: { status: 'accepted' } }
  }

  async function receiveVerification({ headers, rawBody, method = 'POST', path = '/verify-command' }) {
    if (!verifyCommand) return { status: 404, body: { status: 'not_found' } }
    const verified = verifyRequest({ headers, rawBody, method, path }, clock())
    if (!verified.ok) return { status: 401, body: { status: 'unauthorized' } }
    let message
    try {
      message = JSON.parse(rawBody)
    } catch {
      return { status: 422, body: { status: 'invalid' } }
    }
    if (message?.operation !== 'verify-command' || typeof message.document_id !== 'string'
      || !Number.isSafeInteger(message.generation) || !message.range || typeof message.range.relative_start !== 'string'
      || typeof message.range.relative_end !== 'string' || typeof message.range.replacement !== 'string') {
      return { status: 422, body: { status: 'invalid' } }
    }
    try {
      return { status: 200, body: await verifyCommand(message) }
    } catch (error) {
      if (error?.code === 'collaboration_epoch_mismatch') return { status: 409, body: { status: 'generation_changed' } }
      return { status: 503, body: { status: 'projection_pending' } }
    }
  }

  /** A message from the Redis channel; true when it was applied. */
  function receiveRedis(raw) {
    const parsed = parseControlMessage(raw)

    if (!parsed.ok) {
      stats.invalid += 1
      log.warn?.(`Vaulter collab hub: an unreadable control message on ${CONTROL_CHANNEL} was ignored (${parsed.reason})`)

      return false
    }

    dispatch(parsed.message, 'redis')

    return true
  }

  // Pub/sub has no replay. Spread catch-up across hubs recovering from the same outage.
  function recheckAfterGap(source, client) {
    const timer = setTimeout(() => {
      if (client === (source === 'redis' ? subscriber : postgres)) {
        dispatch({ scope: 'global' }, source)
      }
    }, 1 + Math.floor(Math.random() * 500))
    timer.unref?.()
  }

  /** Subscribe to the Redis channel (a client of its own: a subscribed connection serves nothing else). */
  async function subscribe(url = conf.controlRedisUrl) {
    if (typeof url !== 'string' || url === '' || subscriber !== null) {
      return subscriber
    }

    const make = redisFactory ?? (async (target) => {
      const { default: IORedis } = await import('ioredis')

      return new IORedis(target)
    })

    subscriber = await make(url)
    subscriber.on?.('message', (channel, message) => {
      if (channel === CONTROL_CHANNEL) {
        receiveRedis(message)
      }
    })
    subscriber.on?.('error', (error) => log.error?.(`Vaulter collab hub: the control subscription failed: ${error?.message ?? error}`))
    const client = subscriber
    await client.subscribe(CONTROL_CHANNEL)
    client.on?.('ready', () => recheckAfterGap('redis', client))

    return subscriber
  }

  function receivePostgres(raw) {
    let notification
    try {
      notification = JSON.parse(raw)
    } catch {
      stats.invalid += 1
      return
    }
    if (typeof notification?.body !== 'string') {
      stats.invalid += 1
      return
    }
    receiveHttp({
      rawBody: notification.body,
      headers: {
        [TIMESTAMP_HEADER]: notification.timestamp,
        [SIGNATURE_HEADER]: notification.signature,
        [SIGNATURE_V2_HEADER]: notification.signature_v2,
      },
    }, 'postgres')
  }

  /** Own a session-bound LISTEN connection and re-subscribe whenever the session is lost. */
  async function subscribePostgres(url = conf.controlPostgresUrl) {
    if (!url || postgres !== null || listenRetry !== null) return

    let hadGap = false
    async function listen() {
      const client = postgresFactory({ connectionString: url, connectionTimeoutMillis: 5000, keepAlive: true })
      postgres = client
      function retry(error) {
        if (postgres !== client) return
        hadGap = true
        postgres = null
        postgresReady = false
        log.error?.(`Vaulter collab hub: PostgreSQL control subscription lost: ${error?.code ?? 'connection closed'}`)
        void client.end().catch(() => {})
        listenRetry = setTimeout(() => {
          listenRetry = null
          void listen()
        }, 1000)
        listenRetry.unref?.()
      }
      client.on('error', retry)
      client.on('end', retry)
      client.on('notification', ({ channel, payload }) => {
        if (postgres === client && channel === POSTGRES_CONTROL_CHANNEL) receivePostgres(payload)
      })
      try {
        await client.connect()
        await client.query(`LISTEN ${POSTGRES_CONTROL_CHANNEL}`)
        if (postgres !== client) return
        postgresReady = true
        if (hadGap) recheckAfterGap('postgres', client)
        hadGap = false
      } catch (error) {
        retry(error)
      }
    }
    await listen()
  }

  async function close() {
    const client = subscriber
    const postgresClient = postgres

    subscriber = null
    postgres = null
    postgresReady = false
    clearTimeout(listenRetry)
    listenRetry = null
    await postgresClient?.end()

    try {
      await client?.quit?.()
    } catch {
      client?.disconnect?.()
    }
  }

  return {
    maxBytes: MAX_CONTROL_BYTES,
    receiveHttp,
    receiveVerification,
    receiveRedis,
    subscribe,
    subscribePostgres,
    postgresReady: () => postgresReady,
    close,
    subscriber: () => subscriber,
    stats: () => ({ ...stats }),
  }
}
