import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'
import { json, scene, session } from '../../../packages/hub/test/support/live.js'
import { compose, exitCode, signal, standEnv, up } from '../../../packages/hub/test/support/stand.js'

const stand = standEnv()
const root = fileURLToPath(new URL('../../', import.meta.url))
const previous = resolve(process.env.VAULTER_STAND_PREVIOUS_CLIENT)
const candidate = resolve(process.env.VAULTER_STAND_CANDIDATE_CLIENT
  ?? join(root, '../packages/vue-collaboration/dist/vaulter-vue-collaboration.js'))
const phpRelease = process.env.VAULTER_STAND_PHP_RELEASE
assert.ok(phpRelease, 'Set VAULTER_STAND_PHP_RELEASE to the exact PHP package tag or commit')

async function artifact(file) {
  const manifest = JSON.parse(await readFile(join(dirname(file), '../package.json'), 'utf8'))
  assert.equal(manifest.name, '@vaulter/vue-collaboration')
  return { version: manifest.version, sha256: createHash('sha256').update(await readFile(file)).digest('hex') }
}

const clients = { previous: await artifact(previous), candidate: await artifact(candidate) }
assert.notEqual(clients.previous.sha256, clients.candidate.sha256, 'Use distinct published and candidate artifacts')
const php = (await compose(stand, 'exec', '-T', 'backend', 'php', '-r', 'echo PHP_VERSION;')).stdout.trim()
const container = (await compose(stand, 'ps', '-q', 'hub-a')).stdout.trim()
assert.match(container, /^[a-f0-9]+$/)
const { execFile } = await import('node:child_process')
const { promisify } = await import('node:util')
const docker = promisify(execFile)
const imageId = (await docker('docker', ['inspect', '--format', '{{.Image}}', container])).stdout.trim()
assert.match(imageId, /^sha256:[a-f0-9]{64}$/)
const digests = JSON.parse((await docker('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', imageId])).stdout) ?? []
const web = await createServer({
  root, configFile: false, logLevel: 'error',
  resolve: {
    alias: { '@previous-client': previous, '@candidate-client': candidate },
    dedupe: ['yjs', 'vue', '@hocuspocus/provider'],
  },
  server: {
    host: '127.0.0.1', port: Number(process.env.VAULTER_E2E_VITE_PORT ?? 5273), strictPort: true,
    fs: { allow: [root, join(root, '../node_modules'), dirname(previous), dirname(candidate)] },
  },
})
let browser
try {
  await web.listen()
  const origin = web.resolvedUrls.local[0] + 'upgrade.html'
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chromium' })
  const page = await browser.newPage()
  const { node_id: node } = await scene(stand.backend)
  const journal = () => json(stand.backend + '/e2e/document/' + node + '/journal')
  async function connect(release) {
    await page.goto(origin + '?' + release)
    await page.waitForFunction(() => !!window.upgrade)
    const descriptor = await session(stand.backend, node, 1)
    assert.equal(descriptor.version, 'yjs/2')
    await page.evaluate(input => window.upgrade.open(input), { ...descriptor, endpoint: stand.hubA })
    await page.waitForFunction(() => window.upgrade.ready())
    return descriptor.generation
  }
  const generation = await connect('previous')
  const accepted = randomUUID()
  const local = randomUUID()
  await page.evaluate(text => window.upgrade.edit(text), accepted)
  await page.waitForFunction(() => window.upgrade.saved())
  const before = await journal()
  assert.ok(before.receipts.length >= 2)
  await page.evaluate(data => window.upgrade.legacyDraft(data), { node, generation, text: local })
  await signal(stand, 'SIGTERM', 'hub-a')
  assert.equal(await exitCode(stand, 'hub-a'), 0)
  await page.evaluate(() => window.upgrade.close())
  await up(stand, 'hub-a')
  assert.equal(await connect('candidate'), generation)
  await page.waitForFunction(value => window.upgrade.draft()?.includes(value), local)
  const contents = await page.evaluate(() => window.upgrade.content())
  assert.equal(contents.split(accepted).length, 2)
  assert.ok(!contents.includes(local))
  const restored = await journal()
  assert.equal(restored.generation, generation)
  assert.equal(restored.head_seq, before.head_seq)
  assert.deepEqual(restored.receipts, before.receipts)
  await page.evaluate(value => window.upgrade.edit(value), randomUUID())
  await page.waitForFunction(() => window.upgrade.saved())
  const after = await journal()
  assert.ok(Number(after.head_seq) > Number(before.head_seq))
  assert.equal(after.generation, generation)
  console.log(JSON.stringify({
    scenario: 'office-client-upgrade', php, phpRelease, clients, imageId, digests,
    profile: after.profile, generation, before: before.head_seq, after: after.head_seq,
    checkpoint: after.checkpoint_seq, acceptedReceipts: after.receipts.length,
  }))
} finally {
  await browser?.close()
  await web.close()
}
