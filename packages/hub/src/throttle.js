import { isIP } from 'node:net'
import { RATE_LIMITED } from './rooms.js'

function proxyAddress(headers) {
  const read = (name) => headers?.get?.(name) ?? headers?.[name]
  const real = read('x-real-ip')?.trim()
  const forwarded = read('x-forwarded-for')?.split(',')[0].trim()

  return isIP(real) ? real : isIP(forwarded) ? forwarded : null
}

function clientAddress({ requestHeaders, request, connection }) {
  return proxyAddress(requestHeaders ?? request?.headers)
    ?? request?.socket?.remoteAddress ?? connection?.remoteAddress
}

// Per-hub fixed windows. Only authentication failures can extend a refusal beyond the window.
export class Throttle {
  buckets = new Map()
  warned = false
  nextSweep = 0

  constructor({ throttle, throttleSeconds, banTime, isProduction }, log = console) {
    this.configuration = { throttle, consideredSeconds: throttleSeconds, banTime }
    this.windowMs = throttleSeconds * 1000
    this.connectLimit = throttle * 10
    this.expectProxy = isProduction
    this.log = log
  }

  async onUpgrade({ request, socket }) {
    // crossws forwards the headers but drops the Node socket before onConnect.
    if (!proxyAddress(request.headers)) {
      if (this.expectProxy && !this.warned) {
        this.warned = true
        this.log.warn('Missing X-Real-IP or X-Forwarded-For. Using the socket address for collaboration limits.')
      }
      const address = request.socket?.remoteAddress ?? socket?.remoteAddress
      if (address) request.headers['x-real-ip'] = address
    }
  }

  bucket(address, now) {
    if (now >= this.nextSweep) {
      for (const [ip, bucket] of this.buckets) {
        if (bucket.until <= now && bucket.bannedUntil <= now) this.buckets.delete(ip)
      }
      this.nextSweep = now + this.windowMs
    }

    let bucket = this.buckets.get(address)
    if (!bucket || (bucket.until <= now && bucket.bannedUntil <= now)) {
      bucket = { until: now + this.windowMs, connections: 0, failures: 0, bannedUntil: 0 }
      this.buckets.set(address, bucket)
    }
    return bucket
  }

  async onConnect(payload) {
    const address = clientAddress(payload)
    const now = Date.now()
    const bucket = address && this.bucket(address, now)
    if (!bucket || bucket.bannedUntil > now || ++bucket.connections > this.connectLimit) {
      throw Object.assign(new Error(RATE_LIMITED.reason), RATE_LIMITED)
    }
  }

  failedAuthentication(payload) {
    const address = clientAddress(payload)
    if (!address) return

    const now = Date.now()
    const bucket = this.bucket(address, now)
    if (bucket.bannedUntil <= now && ++bucket.failures >= this.configuration.throttle) {
      bucket.bannedUntil = now + this.configuration.banTime * 60_000
      bucket.failures = 0
    }
  }
}
