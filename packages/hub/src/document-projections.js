import { isDeepStrictEqual, types } from 'node:util'
import * as Y from 'yjs'
import { SUPPORTED_SCHEMA_TYPES } from './config.js'
import { FIRST_PARTY_OFFICE_TYPES, isSafeJsonKey, validateJsonDocumentSnapshot } from './schema.js'

const DOCUMENT_TYPE_KEY = /^[a-z0-9-]+\/[a-z0-9-]+$/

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

function normalizeProjection(entry, { allowVaulterNamespace }) {
  if (!entry || typeof entry !== 'object') {
    throw new TypeError('Invalid document projection')
  }
  const { documentType, schemaVersion, stateFormat, seed, project } = entry
  const validNamespace = allowVaulterNamespace
    ? !SUPPORTED_SCHEMA_TYPES.includes(documentType)
    : !documentType?.startsWith?.('vaulter/')
  if (typeof documentType !== 'string' || !DOCUMENT_TYPE_KEY.test(documentType) ||
      !validNamespace || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1 ||
      stateFormat !== 'yjs-update-v2' || !synchronousHandler(seed) || !synchronousHandler(project)) {
    throw new TypeError(allowVaulterNamespace ? 'Invalid document projection' : 'Invalid host document projection')
  }
  return Object.freeze({ documentType, schemaVersion, stateFormat, seed, project })
}

/**
 * Builds a strict, synchronous, lossless Y.Map JSON-document codec for a strict-profile Yjs room.
 * Rejects foreign Yjs roots, sequence/text smuggling under the map root, prototype-pollution keys,
 * integer top-level keys, non-finite numbers, invalid UTF-16 surrogates, and excessive nesting depth.
 */
export function createJsonMapProjection({
  documentType,
  schemaVersion = 1,
  stateFormat = 'yjs-update-v2',
  rootName = 'content',
  validate = null,
}) {
  if (typeof rootName !== 'string' || rootName === '' || !isSafeJsonKey(rootName)) {
    throw new TypeError('Invalid Yjs map root name')
  }
  if (validate !== null && !synchronousHandler(validate)) {
    throw new TypeError('Expected a synchronous document validator')
  }
  return normalizeProjection({
    documentType,
    schemaVersion,
    stateFormat,
    seed(doc, snapshot) {
      if (!validateJsonDocumentSnapshot(snapshot)) {
        throw new TypeError('Invalid JSON document snapshot')
      }
      if (validate !== null && validate(snapshot) === false) {
        throw new TypeError('Document snapshot failed schema validation')
      }
      const root = doc.getMap(rootName)
      for (const [entryKey, value] of Object.entries(snapshot)) {
        root.set(entryKey, structuredClone(value))
      }
    },
    project(doc, ctx) {
      const entries = ctx.readMapRoot(rootName, [rootName])
      const result = {}
      for (const [entryKey, value] of entries) {
        if (!isSafeJsonKey(entryKey)) {
          throw new TypeError('Unsafe document property key')
        }
        Object.defineProperty(result, entryKey, {
          value: structuredClone(value),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      if (!validateJsonDocumentSnapshot(result)) {
        throw new TypeError('Invalid projected JSON document')
      }
      if (validate !== null && validate(result) === false) {
        throw new TypeError('Projected document failed schema validation')
      }
      return result
    },
  }, { allowVaulterNamespace: true })
}

const DEFAULT_OFFICE_ROOTS = Object.freeze({
  'vaulter/slides': 'slides',
  'vaulter/board': 'board',
  'vaulter/html': 'html',
})

/** Pluggable process-level codec registry (seeded with first-party Office JSON-map codecs). */
const registeredProjections = new Map()

for (const documentType of FIRST_PARTY_OFFICE_TYPES) {
  const codec = createJsonMapProjection({
    documentType,
    schemaVersion: 1,
    stateFormat: 'yjs-update-v2',
    rootName: DEFAULT_OFFICE_ROOTS[documentType] ?? 'content',
  })
  registeredProjections.set(key(codec.documentType, codec.schemaVersion, codec.stateFormat), codec)
}

/**
 * Registers a pluggable Yjs document projection codec (including first-party `vaulter/*` Office
 * types alongside built-in TipTap types). Built-in TipTap schemas (`vaulter/rich-text`,
 * `vaulter/markdown`) cannot be overridden. Returns an idempotent dispose function.
 */
export function registerDocumentProjection(documentType, codec, { replace = false } = {}) {
  if (!codec || typeof codec !== 'object') {
    throw new TypeError('Invalid document projection')
  }
  const normalized = normalizeProjection({
    documentType,
    schemaVersion: codec.schemaVersion ?? 1,
    stateFormat: codec.stateFormat ?? 'yjs-update-v2',
    seed: codec.seed,
    project: codec.project,
  }, { allowVaulterNamespace: true })
  const id = key(normalized.documentType, normalized.schemaVersion, normalized.stateFormat)
  const previous = registeredProjections.get(id)
  if (previous !== undefined && !replace) {
    throw new TypeError('Duplicate document projection')
  }
  registeredProjections.set(id, normalized)

  let disposed = false
  return () => {
    if (disposed) return false
    disposed = true
    if (registeredProjections.get(id) !== normalized) return false
    if (previous !== undefined) {
      registeredProjections.set(id, previous)
    } else {
      registeredProjections.delete(id)
    }
    return true
  }
}

export function registeredDocumentProjections() {
  return Object.freeze([...registeredProjections.values()])
}

class Registry {
  #entries = new Map()

  constructor(entries) {
    if (!Array.isArray(entries)) throw new TypeError('Expected an array of document projections')
    for (const [id, entry] of registeredProjections) {
      this.#entries.set(id, entry)
    }
    for (const raw of entries) {
      const normalized = normalizeProjection(raw, { allowVaulterNamespace: false })
      const id = key(normalized.documentType, normalized.schemaVersion, normalized.stateFormat)
      if (this.#entries.has(id)) throw new TypeError('Duplicate host document projection')
      this.#entries.set(id, normalized)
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
  return validateJsonDocumentSnapshot(value)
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
