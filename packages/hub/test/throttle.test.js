import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildServer } from '../src/index.js'
import { Throttle } from '../src/throttle.js'
import { ROOM, roomClaims, token } from './support/revocation.js'

const settings = { throttle: 15, throttleSeconds: 60, banTime: 5 }

// Like crossws, pass only the upgraded headers through to the document hooks.
async function connect(throttle, remoteAddress, headers = {}) {
  await throttle.onUpgrade({ request: { headers, socket: { remoteAddress } } })
  const payload = {
    requestHeaders: new Headers(headers),
    documentName: ROOM,
    token: token(roomClaims({ exp: Math.floor(Date.now() / 1000) + 300 })),
  }
  await throttle.onConnect(payload)
  return payload
}

test('headerless socket addresses have independent connection windows and one production warning', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const warn = t.mock.fn()
  const throttle = new Throttle({ ...settings, isProduction: true }, { warn })
  for (let i = 0; i < 150; i++) await connect(throttle, '192.0.2.1')
  await assert.rejects(connect(throttle, '192.0.2.1'), /rate_limited/)
  await connect(throttle, '192.0.2.2')
  assert.equal(warn.mock.callCount(), 1)
  t.mock.timers.tick(60_000)
  await connect(throttle, '192.0.2.1')
})

test('valid NAT reconnects above 15 pass, while backend denials ban only that address for five minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let allowed = true
  const server = await buildServer({ backend: { authenticate: async () => ({ allowed, status: allowed ? 200 : 401 }) } })
  t.after(() => server.destroy())
  const throttle = server.configuration.extensions[0]
  const login = async (ip) => server.configuration.onAuthenticate(await connect(throttle, ip))

  for (let i = 0; i < 30; i++) await login('192.0.2.1')
  allowed = false
  for (let i = 0; i < 15; i++) await assert.rejects(login('192.0.2.1'), /rejected by the Vaulter backend/)
  allowed = true
  await assert.rejects(login('192.0.2.1'), /rate_limited/)
  await login('192.0.2.2')
  t.mock.timers.tick(299_999)
  await assert.rejects(login('192.0.2.1'), /rate_limited/)
  t.mock.timers.tick(1)
  await login('192.0.2.1')
})

test('proxy addresses take precedence over the shared socket, preferring X-Real-IP', async () => {
  const throttle = new Throttle({ ...settings, throttle: 1 })
  const proxy = '192.0.2.1'
  throttle.failedAuthentication(await connect(throttle, proxy, {
    'x-real-ip': '192.0.2.2', 'x-forwarded-for': '192.0.2.3',
  }))
  await connect(throttle, proxy, { 'x-forwarded-for': '192.0.2.3' })
  await assert.rejects(connect(throttle, proxy, { 'x-forwarded-for': '192.0.2.2, 192.0.2.4' }), /rate_limited/)
})
