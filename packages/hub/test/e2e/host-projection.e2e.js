import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import * as Y from 'yjs'
import { closeAll, connect, eventually, json, restore, session, stored } from '../support/live.js'

// The isolated Laravel test host registers fixture/items, grants writer/viewer, and
// serves GET /e2e/items like /e2e/setup. Run against an empty, isolated journal.
const backend = process.env.VAULTER_E2E_BACKEND
const ports = [process.env.VAULTER_E2E_HUB_PORT, process.env.VAULTER_E2E_HUB_B_PORT].map(Number)
if (!backend || !process.env.VAULTER_COLLAB_CONTROL_REDIS_URL || !process.env.VAULTER_COLLAB_WEBHOOK_SECRET ||
    !ports.every(port => Number.isInteger(port) && port > 0) || Math.abs(ports[0] - ports[1]) < 2) {
  throw new Error('Provide the isolated host, Redis control URL, signing secret and two distinct Hub port pairs')
}

const launcher = `
  import { main } from '@vaulter/collaboration-hub/cli'
  const code = await main(process.argv.slice(1), { documentProjections: [{
    documentType: 'fixture/items', stateFormat: 'yjs-update-v2', schemaVersion: 1,
    seed(doc, snapshot) {
      for (const [key, value] of Object.entries(snapshot.items)) doc.getMap('items').set(key, value)
    },
    project(doc, ctx) {
      const items = Object.fromEntries(ctx.readMapRoot('items', ['items']))
      if (!Object.values(items).every(Number.isSafeInteger)) throw new TypeError()
      return { items }
    },
  }] })
  if (code !== null) process.exitCode = code
`

function launch(t, port, ...args) {
  const command = args[0] === 'stock' ? ['src/cli.js', 'serve'] : ['--input-type=module', '-e', launcher, ...args]
  const child = spawn(process.execPath, command, {
    cwd: new URL('../../', import.meta.url),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      VAULTER_BACKEND_URL: backend,
      VAULTER_COLLAB_STRICT_PROFILE: 'true',
      VAULTER_COLLAB_PORT: String(port),
      VAULTER_COLLAB_MANAGEMENT_PORT: String(port + 1),
      VAULTER_COLLAB_INSTANCE_NAME: 'projection-' + port,
      // Both workers do their first pass before the document exists.
      VAULTER_COLLAB_COMPACTION_INTERVAL_MS: args[0] === 'compact' ? '100' : '120000',
      VAULTER_COLLAB_READY_BACKEND_TTL_MS: '130000',
    },
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const exited = once(child, 'close')
  const ready = () => eventually(async () => {
    if (child.exitCode !== null) throw new Error('Hub stopped before readiness')
    return fetch(`http://127.0.0.1:${port + 1}/readyz`).then(r => r.ok, () => false)
  }, 'ready Hub')
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await exited
  })
  return { child, ready, exited, output: () => output }
}

test('two strict Hubs recover an uncheckpointed host edit, compact once and fence a restored revision', async t => {
  const clients = []
  t.after(() => closeAll(clients))
  const servers = ports.map(port => launch(t, port, 'serve'))
  await Promise.all(servers.map(server => server.ready()))
  const { node_id: id, writer_user: user, first_revision_id: revision } = await json(backend + '/e2e/items')
  const journal = () => json(backend + '/e2e/document/' + id + '/journal')
  const open = async i => connect('ws://127.0.0.1:' + ports[i], await session(backend, id, user, 1), clients, 25000)
  const writer = await open(0)
  assert.equal(writer.doc.getMap('items').get('a'), 1)
  function edit(client, action) {
    let bytes
    client.doc.once('update', update => { bytes = update })
    action(client.doc.getMap('items'))
    return { ...client.sendRawEnvelope(bytes), bytes }
  }

  // Drop the first acknowledgement before the client records it. Confirm the
  // committed receipt independently, then repeat the exact envelope.
  let dropped = false
  writer.acks.set = () => { dropped = true }
  const update = edit(writer, items => items.set('b', 2))
  await eventually(() => dropped, 'lost acknowledgement')
  delete writer.acks.set
  const seq = (await journal()).receipts.find(r => r.update_id === update.id).seq
  writer.sendRawEnvelope(update.bytes, update.id)
  assert.equal(await writer.ack(update.id), seq)
  const before = await journal()
  assert.equal(before.head_seq, seq)
  assert.equal(before.checkpoint_seq, 0)
  assert.equal(before.receipts.filter(r => r.update_id === update.id).length, 1)
  closeAll(clients)
  servers[0].child.kill('SIGKILL')
  await servers[0].exited

  const successor = await open(1)
  const live = Object.fromEntries(successor.doc.getMap('items'))
  assert.deepEqual(live, { a: 1, b: 2 })
  await json(backend + '/e2e/document/' + id + '/drain', { method: 'POST' })
  const compactions = ports.map(port => launch(t, port, 'compact', '--pending', '--deadline=15'))
  for (const run of compactions) assert.equal((await run.exited)[0], 0, run.output())
  assert.equal(compactions.filter(run => run.output().includes('1 checkpoint(s) published')).length, 1)
  assert.equal((await journal()).checkpoint_seq, seq)
  assert.deepEqual((await stored(backend, id)).content, { items: live })

  const deletion = edit(successor, items => items.delete('a'))
  await successor.ack(deletion.id)
  const bad = new Y.Doc()
  bad.clientID = successor.boundClientId
  bad.getMap('unexpected').set('x', 1)
  const invalid = successor.sendRawEnvelope(Y.encodeStateAsUpdate(bad))
  bad.destroy()
  await eventually(() => successor.nacks.some(n => n.id === invalid.id), 'refused unknown root')
  assert.equal((await journal()).head_seq, seq + 1)
  await json(backend + '/e2e/document/' + id + '/drain', { method: 'POST' })
  const flush = launch(t, ports[0], 'compact', '--pending', '--deadline=15')
  assert.equal((await flush.exited)[0], 0, flush.output())
  assert.deepEqual((await stored(backend, id)).content, { items: { b: 2 } })
  await restore(backend, id, revision, user)
  const late = edit(successor, items => items.set('late', 3))
  await eventually(() => successor.closes.some(close => close.code === 4409), 'stale epoch close')
  assert.equal(successor.acks.has(late.id), false)
  closeAll(clients)
  const restored = await open(1)
  assert.deepEqual(Object.fromEntries(restored.doc.getMap('items')), { a: 1 })
})

test('rollback closes grants, drains with the compatible Hub and retains the latest snapshot without registration', async t => {
  const clients = []
  t.after(() => closeAll(clients))
  const live = launch(t, ports[0], 'serve')
  await live.ready()
  const { node_id: id, writer_user: user, first_revision_id: revision } = await json(backend + '/e2e/items')
  const api = backend + '/api/vaulter/v1/documents/' + id
  const journal = () => json(backend + '/e2e/document/' + id + '/journal')
  const writer = await connect('ws://127.0.0.1:' + ports[0], await session(backend, id, user, 1), clients, 25000)
  let bytes
  writer.doc.once('update', update => { bytes = update })
  writer.doc.getMap('items').set('retained', 17)
  const { id: editId } = writer.sendRawEnvelope(bytes)
  const seq = await writer.ack(editId)
  const before = await journal()
  assert.equal(before.head_seq, seq)
  assert.ok(before.checkpoint_seq < seq)
  assert.equal(before.pending_through_seq, seq)
  closeAll(clients)

  // The fixture closes the grant issuer and starts the managed drain.
  // Leave the checkpoint receiver and the compatible worker installed.
  await json(backend + '/e2e/items/close-grants', { method: 'POST' })
  const refused = await fetch(api + '/collaboration/session', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-E2E-User': String(user) },
    body: JSON.stringify({ schema_version: 1 }),
  })
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).code, 'collaboration_unavailable')
  await json(backend + '/e2e/document/' + id + '/drain', { method: 'POST' })
  const drain = launch(t, ports[1], 'compact', '--pending', '--deadline=15')
  assert.equal((await drain.exited)[0], 0, drain.output())
  const settled = await journal()
  assert.equal(settled.generation, before.generation)
  assert.equal(settled.head_seq, seq)
  assert.equal(settled.checkpoint_seq, seq)
  assert.equal(settled.pending_through_seq, null)
  assert.deepEqual(settled.receipts, before.receipts)
  const checkpoint = await stored(backend, id)
  assert.deepEqual(checkpoint.content, { items: { a: 1, retained: 17 } })
  live.child.kill('SIGTERM')
  await live.exited
  await json(backend + '/e2e/items/retire', { method: 'POST' })
  const stock = launch(t, ports[1], 'stock')
  await stock.ready()
  const latest = (await json(api + '/content', { user })).data.content
  const original = (await json(api + '/revisions/' + revision, { user })).data.content
  assert.deepEqual(latest, checkpoint.content)
  assert.deepEqual(original, { items: { a: 1 } })
  assert.deepEqual(await stored(backend, id), checkpoint)
  assert.deepEqual((await journal()).receipts, before.receipts)
  t.diagnostic(JSON.stringify({
    grants: refused.status, head: seq, from: before.checkpoint_seq, through: settled.checkpoint_seq,
    pending: settled.pending_through_seq, receipts: settled.receipts.length, stock: true, original, latest,
  }))
})
