import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Y from 'yjs'
import { useCollaboration } from '@vaulter/vue-collaboration'
import { closeAll, connect, eventually, json, session, stateOn, text } from '../support/live.js'

const BACKEND = process.env.VAULTER_E2E_BACKEND
const HUB_PORT = process.env.VAULTER_E2E_STRICT_HUB_PORT ?? '18434'
const HUB = process.env.VAULTER_E2E_STRICT_HUB ?? `ws://127.0.0.1:${HUB_PORT}`

if (!BACKEND) {
  throw new Error('Set VAULTER_E2E_BACKEND (run through scripts/collab-e2e.sh).')
}

const cli = fileURLToPath(new URL('../../src/cli.js', import.meta.url))
const barrier = fileURLToPath(new URL('../../../../e2e/tests/support/strict-hub-barriers.mjs', import.meta.url))
const clients = []
const hubs = []

async function stopHub(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const ended = once(child, 'exit')
  child.kill('SIGKILL')
  await ended
}

async function startStrictHub(name, barrierDir) {
  const port = String(HUB_PORT)
  const managementPort = String(Number(port) + 1)
  const args = barrierDir ? ['--import', barrier, cli, 'serve'] : [cli, 'serve']
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      VAULTER_COLLAB_MODE: 'durable',
      VAULTER_COLLAB_STRICT_PROFILE: 'true',
      VAULTER_COLLAB_REDIS_URL: '',
      VAULTER_COLLAB_CONTROL_REDIS_URL: '',
      VAULTER_COLLAB_INSTANCE_NAME: name,
      VAULTER_COLLAB_PORT: port,
      VAULTER_COLLAB_MANAGEMENT_PORT: managementPort,
      VAULTER_LARAVEL_WEBHOOK_URL: `${BACKEND}/api/vaulter/v1`,
      VAULTER_COLLAB_WEBHOOK_SECRET: process.env.VAULTER_COLLAB_WEBHOOK_SECRET ?? 'e2e-collab-webhook-secret',
      VAULTER_COLLAB_THROTTLE: '1000',
      ...(barrierDir ? { VAULTER_A42_BARRIERS: barrierDir } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  hubs.push(child)
  await eventually(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${managementPort}/livez`)).ok
    } catch {
      return false
    }
  }, `strict hub ${name} livez`)
  return child
}

const journal = scene => json(`${BACKEND}/e2e/document/${scene.node_id}/journal`)
// A successor may have to wait for the full 15-second owner lease before syncing.
const joinRoom = async (scene, user) => connect(HUB, await session(BACKEND, scene.node_id, user), clients, 30_000)

async function peers(scene) {
  const second = await joinRoom(scene, scene.second_writer_user)
  const viewer = await joinRoom(scene, scene.viewer_user)
  assert.equal(second.descriptor.mode, 'write')
  assert.equal(viewer.descriptor.mode, 'read')
  return [second, viewer]
}

function singleEffect(before, after) {
  assert.equal(after.profile, 'strict')
  assert.equal(after.generation, before.generation)
  assert.equal(after.head_seq, before.head_seq + 1)
  assert.equal(after.receipts.length, before.receipts.length + 1)
  assert.deepEqual(after.receipts.slice(0, -1), before.receipts)
  assert.equal(after.receipts.at(-1).seq, after.head_seq)
}

async function verifyRecovery(scene, committed, docs, words) {
  const recovered = await journal(scene)
  assert.ok(recovered.owner_fence > committed.owner_fence)
  assert.equal(recovered.generation, committed.generation)
  assert.equal(recovered.head_seq, committed.head_seq)
  assert.deepEqual(recovered.receipts, committed.receipts)
  const reopened = await stateOn(HUB, await session(BACKEND, scene.node_id, scene.viewer_user))
  for (const content of [...docs.map(text), reopened]) {
    assert.equal(content.split(words).length - 1, 1)
  }
}

afterEach(async () => {
  closeAll(clients)
  await Promise.all(hubs.splice(0).map(stopHub))
})

test('strict A42 commits before hub crash, rejects forged clientID=100, and recovers cleanly on next hub', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vaulter-cmd-crash-'))
  try {
    const first = await startStrictHub('cmd-crash-a', dir)
    const scene = await json(`${BACKEND}/e2e/setup?scenario=A42`)
    const writerSession = await session(BACKEND, scene.node_id, scene.writer_user)
    assert.equal(writerSession.options.writer_binding, true)

    const writer = await connect(HUB, writerSession, clients)
    await eventually(() => text(writer.doc).includes('Аванс в течение 15 дней'), 'strict seed')
    assert.ok(writer.boundClientId >= 0x80000000, 'boundClientId must be >= 2^31')

    // Forged clientID=100 (< 2^31) must be rejected by strict sequencer.
    const forgedDoc = new Y.Doc()
    forgedDoc.clientID = 100
    const p = new Y.XmlElement('paragraph')
    p.insert(0, [new Y.XmlText('FORGED-100')])
    let forgedBytes = null
    forgedDoc.on('update', (bytes) => { forgedBytes = bytes })
    forgedDoc.getXmlFragment('default').push([p])
    const forged = writer.sendRawEnvelope(forgedBytes)
    await eventually(() => writer.nacks.some((n) => n.id === forged.id && n.code === 'client_id_conflict' && n.retry === false), 'client_id_conflict nack')
    forgedDoc.destroy()
    assert.equal(text(writer.doc).includes('FORGED-100'), false)

    // Register A42 and wait for SQL commit barrier before apply, then SIGKILL Hub A.
    const [second, viewer] = await peers(scene)
    const before = await journal(scene)
    const body = { command: 'A42', proposal: crypto.randomUUID(), position: before.head_seq }
    const submit = () => json(`${BACKEND}/e2e/document/${scene.node_id}/command`, { method: 'POST', body })
    const registered = await submit()
    assert.equal(registered.state, 'running')

    await eventually(() => existsSync(join(dir, 'commit-answered')), 'commit-answered barrier')
    const accepted = JSON.parse(await readFile(join(dir, 'commit-answered'), 'utf8'))
    assert.equal(accepted.state, 'committed')
    assert.equal(accepted.to_seq, before.head_seq + 1)
    const committed = await journal(scene)
    singleEffect(before, committed)
    for (const client of [writer, second, viewer]) {
      assert.ok(text(client.doc).includes('Аванс в течение 15 дней'), 'commit held before publication')
    }

    await stopHub(first)
    closeAll(clients)

    // Status API still reports durable committed receipt while Hub A is down.
    const status = await json(`${BACKEND}/e2e/document/${scene.node_id}/command/A42`)
    assert.deepEqual(status, accepted)

    await startStrictHub('cmd-crash-b')
    const author = await joinRoom(scene, scene.writer_user)
    const [peer, reader] = await peers(scene)
    assert.deepEqual(await submit(), accepted)
    const docs = [author.doc, peer.doc, reader.doc]
    for (const doc of docs) assert.ok(text(doc).includes('Аванс в течение 30 дней'))
    await verifyRecovery(scene, committed, docs, 'Основание: решение финансового директора')

    const a43 = await json(`${BACKEND}/e2e/document/${scene.node_id}/command`, {
      method: 'POST',
      body: { command: 'A43', expected: '30', replacement: '45', position: accepted.to_seq },
    })
    assert.equal(a43.state, 'running')
    await eventually(async () => {
      const s = await json(`${BACKEND}/e2e/document/${scene.node_id}/command/A43`)
      return s?.state === 'committed'
    }, 'A43 committed')
    await eventually(() => text(peer.doc).includes('Аванс в течение 45 дней'), 'A43 visible on peer')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('strict browser edit survives a lost ACK on a new owner with the same receipt', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vaulter-edit-crash-'))
  let writer
  try {
    await writeFile(join(dir, 'hold-after-append'), '')
    const first = await startStrictHub('edit-crash-a', dir)
    const scene = await json(`${BACKEND}/e2e/setup?scenario=A42`)
    const ids = []
    writer = useCollaboration(String(scene.node_id), {
      client: { documents: { collaborationSession: node => session(BACKEND, node, scene.writer_user) } },
      envelope: { newId: () => {
        const id = crypto.randomUUID()
        ids.push(id)
        return id
      } },
    })
    await writer.connect()
    await eventually(() => writer.connected.value && !writer.readOnly.value, 'strict Vue writer')
    const [second, viewer] = await peers(scene)
    const before = await journal(scene)
    const words = 'Подтверждение потеряно'
    const paragraph = new Y.XmlElement('paragraph')
    paragraph.insert(0, [new Y.XmlText(words)])
    writer.doc.value.getXmlFragment('default').push([paragraph])

    const barrier = join(dir, 'append-answered')
    await eventually(() => existsSync(barrier), 'PHP accepted the edit before browser ACK')
    const accepted = JSON.parse(await readFile(barrier, 'utf8'))
    assert.equal(accepted.persisted, true)
    assert.deepEqual(ids, [accepted.update_id])
    assert.equal(accepted.generation, before.generation)
    const committed = await journal(scene)
    singleEffect(before, committed)
    const { update_id, seq, sha256 } = accepted
    assert.deepEqual(committed.receipts.at(-1), { update_id, seq, sha256 })
    assert.equal(writer.evidence.value.lastReceipt, null)
    assert.equal(writer.evidence.value.localPendingCount, 1)
    for (const client of [second, viewer]) assert.ok(!text(client.doc).includes(words))

    await stopHub(first)
    writer.disconnect()
    closeAll(clients)
    await startStrictHub('edit-crash-b')
    const [peer, reader] = await peers(scene)
    // A fresh room has replayed the journal before the original author retries.
    for (const client of [peer, reader]) assert.ok(text(client.doc).includes(words))
    await writer.connect()
    await eventually(() => writer.status.value === 'saved', 'same edit acknowledged after reconnect')
    assert.deepEqual(ids, [update_id])
    assert.deepEqual(writer.evidence.value.lastReceipt, { id: update_id, generation: before.generation, seq, sha256 })
    assert.equal(writer.evidence.value.localPendingCount, 0)
    await verifyRecovery(scene, committed, [writer.doc.value, peer.doc, reader.doc], words)

    const other = peer.edit('Второй автор продолжает')
    assert.equal(await peer.ack(other.id), seq + 1)
    await eventually(() => [writer.doc.value, reader.doc].every(doc => text(doc).includes(other.words)), 'second edit visible')
  } finally {
    writer?.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
