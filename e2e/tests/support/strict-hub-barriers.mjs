import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'

const directory = process.env.VAULTER_A42_BARRIERS
if (!directory) throw new Error('Missing test barrier directory')
const fetch = globalThis.fetch
let heldAppend = false
let heldCommit = false

async function holdCommitted(response, name) {
  const path = join(directory, name)
  writeFileSync(`${path}.tmp`, await response.clone().text())
  renameSync(`${path}.tmp`, path)
  // The process gets SIGKILL after the test verifies the PHP commit.
  await new Promise(() => {})
}

globalThis.fetch = async function (url, options) {
  const endpoint = String(url)
  if (endpoint.endsWith('/collaboration/hub/append') && !heldAppend && typeof options?.body === 'string') {
    const { origin } = JSON.parse(options.body)
    if (origin === 'client') {
      heldAppend = true
      if (existsSync(join(directory, 'hold-after-append'))) {
        const response = await fetch(url, options)
        if (response.ok) await holdCommitted(response, 'append-answered')
        return response
      }
      writeFileSync(join(directory, 'append-started'), '')
      while (!existsSync(join(directory, 'append-released'))) await setTimeout(20)
    }
  }
  const response = await fetch(url, options)
  if (endpoint.endsWith('/collaboration/hub/commands/settle') && response.ok && !heldCommit && typeof options?.body === 'string') {
    const { kind } = JSON.parse(options.body)
    if (kind === 'commit') {
      heldCommit = true
      await holdCommitted(response, 'commit-answered')
    }
  }
  return response
}
