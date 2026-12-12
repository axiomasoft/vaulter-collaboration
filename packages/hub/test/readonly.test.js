import { test } from 'node:test'
import assert from 'node:assert/strict'
import matrix from '../../collaboration/tests/Fixtures/office-protocol.json' with { type: 'json' }
import { startMockBackend } from './support/mock-backend.js'
import * as Y from 'yjs'
import { createHooks } from '../src/index.js'
import { NACK, isWriter } from '../src/persistence.js'
import { clientUpdate, envelope, fakeConnection, quietLog, ROOM, testConf } from './support/rooms.js'

// Read-only is enforced by the hub itself (connection readOnly: Hocuspocus drops the connection's
// updates; its envelopes are refused) and an expired token stops every further message — the
// backend refuses both again on its side. A client that does not announce protocol 2 is read-only:
// it cannot send envelopes, so nothing it types could ever be saved.

function token(claims) {
  claims = { sub: '2', sub_type: 'staff', protocol: 'yjs', state_format: 'yjs-update-v1', schema_version: 1, generation: 0, document_id: '42', drive_id: '1', tenant: null, room: ROOM, scope: 'write', jti: 'test', ...claims }
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}.signature`
}

const v2 = new URLSearchParams('protocol=2')

function hooksAnswering(answer, extra = {}) {
  return createHooks({ backend: { authenticate: async () => answer }, conf: testConf(), log: quietLog, ...extra })
}

test('a read-only answer marks the connection read-only and records mode, protocol and expiry in the context', async () => {
  const hooks = hooksAnswering({ allowed: true, mode: 'ro', userId: '2' })
  const connectionConfig = { readOnly: false }
  const exp = Math.floor(Date.now() / 1000) + 600

  const context = await hooks.onAuthenticate({ token: token({ exp }), documentName: ROOM, connectionConfig, requestParameters: v2 })

  assert.equal(connectionConfig.readOnly, true)
  assert.deepEqual(
    { mode: context.mode, readOnly: context.readOnly, userId: context.userId, exp: context.exp, protocol: context.protocol },
    { mode: 'ro', readOnly: true, userId: '2', exp, protocol: 2 },
  )
})

test('a writer that speaks protocol 2 stays writable', async () => {
  const hooks = hooksAnswering({ allowed: true, mode: 'rw', userId: '1' })
  const connectionConfig = { readOnly: true }

  await hooks.onAuthenticate({ token: token({ exp: Math.floor(Date.now() / 1000) + 600 }), documentName: ROOM, connectionConfig, requestParameters: v2 })

  assert.equal(connectionConfig.readOnly, false)
})

test('a writer that does not announce protocol 2 is read-only', async () => {
  for (const requestParameters of [undefined, new URLSearchParams(''), new URLSearchParams('protocol=1')]) {
    const hooks = hooksAnswering({ allowed: true, mode: 'rw', userId: '1' })
    const connectionConfig = { readOnly: false }

    const context = await hooks.onAuthenticate({ token: token({ exp: Math.floor(Date.now() / 1000) + 600 }), documentName: ROOM, connectionConfig, requestParameters })

    assert.equal(connectionConfig.readOnly, true)
    assert.deepEqual([context.readOnly, context.protocol], [true, 1])
  }
})

test('a refused or past-epoch connection never opens; a protocol mismatch is reported', async () => {
  await assert.rejects(hooksAnswering({ allowed: false, mode: 'ro', conflict: null }).onAuthenticate({ token: token({ exp: Math.floor(Date.now() / 1000) + 300 }), documentName: ROOM }), /rejected/)
  await assert.rejects(hooksAnswering({ allowed: false, mode: 'ro', conflict: 'collaboration_epoch_mismatch' }).onAuthenticate({ token: token({ exp: Math.floor(Date.now() / 1000) + 300 }), documentName: ROOM }), /epoch_changed/)
  await assert.rejects(hooksAnswering({ allowed: true, mode: 'rw' }).onAuthenticate({ token: '', documentName: ROOM }), /Missing collaboration token/)

  const mismatched = hooksAnswering({ allowed: false, mode: 'ro', conflict: 'collaboration_protocol_mismatch' })
  await assert.rejects(mismatched.onAuthenticate({ token: token({ exp: Math.floor(Date.now() / 1000) + 300 }), documentName: ROOM }), /rejected/)
  assert.equal(mismatched.persistence.state().protocolMismatch, true)
})

test('a read-only connection\'s envelope is refused and nothing is appended', async () => {
  const appended = []
  const base = new Y.Doc()
  base.getText('t').insert(0, 'checkpoint')
  const hooks = createHooks({
    backend: {
      authenticate: async () => ({ allowed: true, mode: 'ro', userId: '2' }),
      load: async () => ({ generation: 0, schema_version: 1, type: 'vaulter/rich-text', state_version: 1, checkpoint: Buffer.from(Y.encodeStateAsUpdate(base)).toString('base64'), checkpoint_seq: 1, head_seq: 1, content: null, tail: [] }),
      append: async (args) => { appended.push(args); return { ok: true, status: 200, ack: { seq: 2, update_id: args.updateId, generation: 0, persisted: true } } },
    },
    conf: testConf(),
    log: quietLog,
  })
  const context = await hooks.onAuthenticate({ token: token({ exp: Math.floor(Date.now() / 1000) + 600 }), documentName: ROOM, connectionConfig: {}, requestParameters: v2 })
  const document = new Y.Doc()
  const viewer = fakeConnection('viewer')
  await hooks.onLoadDocument({ documentName: ROOM, document, context })
  await hooks.connected({ connection: viewer, context, documentName: ROOM, socketId: 'viewer' })
  const message = envelope(clientUpdate(document, 'viewer typing'))

  await hooks.onStateless({ connection: viewer, documentName: ROOM, document, payload: JSON.stringify(message) })
  await hooks.persistence.ledger.flush()

  assert.deepEqual(viewer.of('nack'), [{ t: 'nack', id: message.id, code: NACK.FORBIDDEN, retry: false }])
  assert.equal(appended.length, 0)
  assert.doesNotMatch(document.getText('t').toString(), /viewer typing/)
})

test('an expired token stops every further message', async () => {
  const hooks = hooksAnswering({ allowed: true, mode: 'rw' })

  await assert.doesNotReject(hooks.beforeHandleMessage({ context: { exp: Math.floor(Date.now() / 1000) + 60 } }))
  await assert.rejects(hooks.beforeHandleMessage({ context: { exp: Math.floor(Date.now() / 1000) - 1 } }), /expired/)
})

test('a reconnect with an expired token is refused with the reason the client renews its session on', async () => {
  const calls = []
  const hooks = createHooks({ backend: { authenticate: async (args) => { calls.push(args); return { allowed: true, mode: 'rw', userId: '1' } } }, conf: testConf(), log: quietLog })
  const expired = token({ exp: Math.floor(Date.now() / 1000) - 5 })

  await assert.rejects(
    hooks.onAuthenticate({ token: expired, documentName: ROOM }),
    (error) => error.reason === 'Collaboration token expired' && error.message === 'Collaboration token expired',
  )
  // Refused before the backend is asked: it would answer an opaque 401.
  assert.equal(calls.length, 0)
})

test('authentication forwards the exact typed credential and retains its read ceiling and state binding', async () => {
  const exp = Math.floor(Date.now() / 1000) + 300
  const credential = token({ sub: '42', sub_type: 'staff', scope: 'read', exp })
  const forwarded = []
  const hooks = createHooks({ backend: { authenticate: async (args) => { forwarded.push(args); return { allowed: true, mode: 'rw', userId: '42' } } }, conf: testConf(), log: quietLog })
  const connectionConfig = {}
  const context = await hooks.onAuthenticate({ token: credential, documentName: ROOM, connectionConfig, requestParameters: v2 })
  assert.deepEqual(forwarded, [{ token: credential, room: ROOM }])
  assert.deepEqual(context.principal, { type: 'staff', id: '42' })
  assert.deepEqual(context.binding, { protocol: 'yjs', stateFormat: 'yjs-update-v1', schemaVersion: 1, generation: 0 })
  assert.equal(context.exp, exp)
  assert.equal(context.mode, 'ro')
  assert.equal(connectionConfig.readOnly, true)
  for (const claims of [{ sub_type: '' }, { room: 'other' }, { schema_version: 0 }, { generation: 1 }]) {
    await assert.rejects(hooks.onAuthenticate({ token: token({ exp, ...claims }), documentName: ROOM }), /Malformed/)
  }
  assert.equal(forwarded.length, 1)
})

test('a strict room writes only through a client session: without one the writer is read-only', async () => {
  const hooks = hooksAnswering({ allowed: true, mode: 'rw', userId: '1', profile: 'strict' }, { conf: { ...testConf(), strictProfile: true } })
  const exp = Math.floor(Date.now() / 1000) + 600
  const session = '0b6c1f0e-3a7d-4c55-9a1e-2f4b8d6c7e10'

  const without = await hooks.onAuthenticate({ token: token({ exp }), documentName: ROOM, connectionConfig: {}, requestParameters: v2 })
  const twice = await hooks.onAuthenticate({ token: token({ exp }), documentName: ROOM, connectionConfig: {},
    requestParameters: new URLSearchParams(`protocol=2&client_session_id=${session}&client_session_id=${session}`) })
  const bound = await hooks.onAuthenticate({ token: token({ exp }), documentName: ROOM, connectionConfig: {},
    requestParameters: new URLSearchParams(`protocol=2&client_session_id=${session}`) })

  assert.deepEqual([without.mode, without.readOnly, without.clientSession], ['ro', true, undefined])
  assert.deepEqual([twice.mode, twice.readOnly], ['ro', true], 'a repeated session parameter binds nothing')
  assert.deepEqual([bound.mode, bound.readOnly, bound.clientSession, bound.profile], ['rw', false, session, 'strict'])
})

for (const row of matrix.profiles) {
  test(`Office handshake: ${row.name} with current and previous clients`, async (t) => {
    const base = new Y.Doc()
    base.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')])
    const checkpoint = Y.encodeStateAsUpdate(base)
    base.destroy()
    const journal = {
      generation: 0, type: 'vaulter/rich-text', profile: row.profile, document_id: '42',
      schema_version: 1, state_version: 1, content: null, checkpoint_seq: 1, head_seq: 1,
      checkpoint: Buffer.from(checkpoint).toString('base64'), tail: [],
    }
    const document = new Y.Doc()
    const appends = []
    const hooks = createHooks({
      conf: testConf({ strictProfile: row.hubStrict, mode: row.mode }),
      log: quietLog,
      backend: {
        authenticate: async () => ({ allowed: true, mode: 'rw', userId: '2', profile: row.profile, boundClientId: 0x80000001 }),
        load: async () => journal,
        acquireOwnership: async request => request.include_log ? { owner_fence: 1, log: journal } : { owner_fence: 1, server_client_id: 2 },
        renewOwnership: async () => {},
        nextCommand: async () => ({ command: null, targets: [] }),
        append: async request => { appends.push(request); return { ok: false } },
      },
    })
    t.after(async () => {
      await hooks.persistence.stopStrict()
      document.destroy()
    })
    let loaded = false
    for (const browser of matrix.browsers) {
      const connectionConfig = {}
      const ctx = await hooks.onAuthenticate({
        token: token({ exp: Math.floor(Date.now() / 1000) + 600 }), documentName: ROOM, connectionConfig,
        requestParameters: new URLSearchParams(browser.query),
      })
      const expected = browser[row.profile] === 'write'
      assert.equal(isWriter(ctx), expected, browser.name)
      // Strict writers may only send fenced envelopes. Hocuspocus sync never writes directly.
      assert.equal(connectionConfig.readOnly, !expected || row.profile === 'strict', browser.name)
      if (!loaded) {
        await hooks.onLoadDocument({ documentName: ROOM, document, context: ctx })
        loaded = true
      }
      const connection = fakeConnection(browser.name)
      connection.context = ctx
      await hooks.connected({ connection, documentName: ROOM, context: ctx, socketId: browser.name })
      assert.partialDeepStrictEqual(connection.of('status').at(-1), { mode: row.mode, profile: row.profile })
      if (!expected) {
        const payload = JSON.stringify(envelope(clientUpdate(document, 'legacy')))
        await hooks.onStateless({ connection, documentName: ROOM, document, payload })
        assert.equal(connection.of('nack').at(-1).code, NACK.FORBIDDEN)
      }
      await hooks.persistence.ledger.flush()
      assert.deepEqual(Y.encodeStateAsUpdate(document), checkpoint)
      assert.equal(appends.length, 0)
    }
  })
}

for (const { code, http } of matrix.refusals) {
  test(`Office handshake: forwards only the known compatibility reason ${code}`, async (t) => {
    const mock = await startMockBackend({ authenticate: () => ({ status: 409, body: http }) })
    t.after(() => mock.close())
    const hooks = createHooks({ conf: testConf(), log: quietLog, backendOptions: mock.backendOptions })
    await assert.rejects(hooks.onAuthenticate({
      token: token({ exp: Math.floor(Date.now() / 1000) + 600 }), documentName: ROOM, requestParameters: v2,
    }), { reason: code })
    assert.deepEqual(mock.calls.map(c => c.endpoint), ['authenticate'])
  })
}
