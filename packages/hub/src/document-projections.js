import { isDeepStrictEqual, types } from 'node:util'
import * as Y from 'yjs'
import { SUPPORTED_SCHEMA_TYPES } from './config.js'
import { isRecord } from './schema.js'

function key(type, version, format) {
  return JSON.stringify([type, version, format])
}

function synchronousHandler(fn) {
  return typeof fn === 'function' && !types.isAsyncFunction(fn) && !types.isGeneratorFunction(fn)
}

function synchronousResult(value) {
  if (typeof value?.then === 'function') {
    // A non-async wrapper can still return a rejected promise. Consume its rejection
    // without leaking host errors, then refuse synchronously before any persistence.
    Promise.resolve(value).catch(() => {})
    throw new TypeError('Expected a synchronous projection')
  }
  return value
}

class Registry {
  #entries = new Map()

  constructor(entries) {
    if (!Array.isArray(entries)) throw new TypeError('Expected an array of document projections')
    for (const { documentType, schemaVersion, stateFormat, seed, project } of entries) {
      if (typeof documentType !== 'string' || !/^[a-z0-9-]+\/[a-z0-9-]+$/.test(documentType) ||
          documentType.startsWith('vaulter/') || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1 ||
          stateFormat !== 'yjs-update-v2' || !synchronousHandler(seed) || !synchronousHandler(project)) {
        throw new TypeError('Invalid host document projection')
      }
      const id = key(documentType, schemaVersion, stateFormat)
      if (this.#entries.has(id)) throw new TypeError('Duplicate host document projection')
      this.#entries.set(id, Object.freeze({ documentType, schemaVersion, stateFormat, seed, project }))
    }
    Object.freeze(this)
  }

  hasType(type) {
    return this.#entries.values().some(entry => entry.documentType === type)
  }

  resolve({ type, schema_version, state_format, profile }) {
    if (SUPPORTED_SCHEMA_TYPES.includes(type)) return null
    const projection = this.#entries.get(key(type, schema_version, state_format))
    if (profile !== 'strict' || !projection) {
      throw Object.assign(new Error(`No compatible document projection for ${type}`), { code: 'unknown_type' })
    }
    return projection
  }
}

// Take a snapshot before starting any listeners. The live room and worker share this exact lookup.
export function registryFor(entries = []) {
  return entries instanceof Registry ? entries : new Registry(entries)
}

function contextFor(doc) {
  let structs
  return Object.freeze({
    readMapRoot(name, allowedRoots) {
      if (!Array.isArray(allowedRoots) || !allowedRoots.includes(name) ||
          [...doc.share.keys()].some(root => !allowedRoots.includes(root))) {
        throw new TypeError('Unexpected Yjs root')
      }
      // A sequence can coexist with map entries under one root. Even its deleted first
      // item retains the root name and a null parentSub in a full update.
      structs ??= Y.decodeUpdateV2(Y.encodeStateAsUpdateV2(doc)).structs
      if (structs.some(item => item.parent === name && item.parentSub === null)) {
        throw new TypeError('Expected only map entries')
      }
      return new Map(doc.getMap(name).entries())
    },
  })
}

// HubCheckpointController decodes into associative PHP arrays. An empty object
// becomes a list, and integer keys are discarded before the host codec is called.
function checkpointObject(value) {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && !keys.some(key => /^(?:0|-?[1-9][0-9]*)$/.test(key)) && jsonValue(value)
}

function jsonValue(value) {
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return true
  if (typeof value === 'string') return value.isWellFormed()
  if (Array.isArray(value)) return value.length === Object.keys(value).length && value.every(jsonValue)
  return isRecord(value) && Object.keys(value).every(key => key.isWellFormed() && jsonValue(value[key]))
}

export function projectHost(projection, doc) {
  let mutated = false
  const onChange = () => { mutated = true }
  doc.on('update', onChange)
  try {
    const content = synchronousResult(projection.project(doc, contextFor(doc)))
    if (mutated || !checkpointObject(content)) throw new TypeError('Expected a JSON document')
    return content
  } catch {
    // Host validation messages can include private document content.
    throw Object.assign(new Error('Host projection refused the document'), { code: 'invalid_update' })
  } finally {
    doc.off('update', onChange)
  }
}

export function seedHost(projection, snapshot, clientId) {
  const seed = new Y.Doc()
  try {
    if (clientId === null || !checkpointObject(snapshot)) throw new TypeError('Expected a seed and reserved client ID')
    seed.clientID = clientId
    synchronousResult(projection.seed(seed, structuredClone(snapshot)))
    if (seed.clientID !== clientId || !isDeepStrictEqual(projectHost(projection, seed), snapshot, true)) {
      throw new TypeError('Incompatible seed')
    }
    return Y.encodeStateAsUpdate(seed)
  } catch {
    throw Object.assign(new Error('Host projection refused the seed'), { code: 'projection_loss' })
  } finally {
    seed.destroy()
  }
}
