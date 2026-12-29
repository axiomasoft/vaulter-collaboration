import { Extension, Mark, Node } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Link from '@tiptap/extension-link'
import Image from '@tiptap/extension-image'
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table'
import { config, parseExtraExtensions } from './config.js'

// The TipTap extensions the hub builds a room from when a document has no Yjs state
// yet (one-time seed from its JSON) and projects back to JSON on every store. They
// mirror the backend allow-list (TipTapSchema): a node the hub does not know is
// dropped from the seed, a node the backend does not know fails every store. Both
// sides are pinned to packages/collaboration/tests/Fixtures/tiptap-schema.json, which
// test/schema-parity.test.js compares against.
//
// Hosts that add nodes through vaulter-documents.tiptap.extra_* must add the matching
// extensions here too (see README).

/** The Y.XmlFragment the editor's Collaboration extension binds to. */
export const FIELD = 'default'

const BlockIdentity = Extension.create({
  name: 'blockIdentity',

  addGlobalAttributes() {
    return [{
      types: ['paragraph', 'heading'],
      attributes: { blockId: { default: null } },
    }]
  },
})

export const REVIEW_SUGGESTION = 'reviewSuggestion'
export const REVIEW_STRUCTURE_PREFIX = 'vaulter:reviewStructure:'
export const REVIEW_STRUCTURE = REVIEW_STRUCTURE_PREFIX + FIELD

export function isReviewId(value) {
  return typeof value === 'string' && value.trim() !== ''
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const INTEGER_KEY = /^(?:0|-?[1-9][0-9]*)$/
const MAX_JSON_DEPTH = 64

export function isRecord(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

export function isSafeJsonKey(key) {
  return typeof key === 'string' && key.isWellFormed() && !UNSAFE_OBJECT_KEYS.has(key)
}

function isValidJsonValue(value, depth, maxDepth) {
  if (depth > maxDepth) return false
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return true
  if (typeof value === 'string') return value.isWellFormed()
  if (Array.isArray(value)) {
    return value.length === Object.keys(value).length
      && value.every((item) => isValidJsonValue(item, depth + 1, maxDepth))
  }
  if (!isRecord(value)) return false
  for (const key of Object.keys(value)) {
    if (!isSafeJsonKey(key) || !isValidJsonValue(value[key], depth + 1, maxDepth)) return false
  }
  return true
}

/**
 * Validates a checkpoint-compatible JSON object snapshot: non-empty plain record, no integer
 * top-level keys (which PHP associative arrays discard), no prototype-pollution keys, valid UTF-16,
 * finite numbers, and bounded nesting depth.
 */
export function validateJsonDocumentSnapshot(value, maxDepth = MAX_JSON_DEPTH) {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.length === 0) return false
  for (const key of keys) {
    if (!isSafeJsonKey(key) || INTEGER_KEY.test(key) || !isValidJsonValue(value[key], 1, maxDepth)) {
      return false
    }
  }
  return true
}

const optionalId = (value) => value === null || isReviewId(value)
const reviewAttributes = {
  suggestionId: isReviewId,
  kind: (value) => ['insert', 'delete', 'mark_change'].includes(value),
  parentId: optionalId,
  groupId: optionalId,
  author: optionalId,
  markName: optionalId,
  markAttrs: (value) => value === null || isRecord(value),
  operation: (value) => value === null || ['added', 'removed'].includes(value),
}

export function isReviewMark(attrs) {
  return isRecord(attrs) && Object.keys(attrs).every((name) => Object.hasOwn(reviewAttributes, name))
    && Object.entries(reviewAttributes).every(([name, validate]) => validate(attrs[name] ?? null))
}

const ReviewSuggestion = Mark.create({
  name: REVIEW_SUGGESTION,
  inclusive: false,
  excludes: '',
  keepOnSplit: false,
  addAttributes() {
    return Object.fromEntries(Object.entries(reviewAttributes).map(([name, validate]) => [name, {
      default: null,
      validate(value) {
        if (!validate(value)) throw new RangeError(`Invalid reviewSuggestion.${name}`)
      },
    }]))
  },
})

const OPTIONAL_MARKS = {
  'vaulter/rich-text': [ReviewSuggestion],
}

const TYPES = {
  // StarterKit (with Underline), Link, Image, Table.
  'vaulter/rich-text': () => [
    StarterKit.configure({ link: false }),
    BlockIdentity,
    Link,
    Image,
    Table,
    TableRow,
    TableHeader,
    TableCell,
  ],
  // Only what Markdown can represent.
  'vaulter/markdown': () => [
    StarterKit.configure({ link: false, underline: false }),
    Link,
  ],
}

export const SUPPORTED_TYPES = Object.freeze(Object.keys(TYPES))

/** First-party Vaulter Office document types backed by strict Yjs JSON-map codecs. */
export const FIRST_PARTY_OFFICE_TYPES = Object.freeze([
  'vaulter/slides',
  'vaulter/board',
  'vaulter/html',
])

export function isSupportedSchemaType(type) {
  return Object.hasOwn(TYPES, type) || FIRST_PARTY_OFFICE_TYPES.includes(type)
}

function compileSingleExtension(spec) {
  const attrs = spec.attrs
    ? Object.fromEntries(
        Object.entries(spec.attrs).map(([attrName, def]) => [
          attrName,
          { default: def && Object.hasOwn(def, 'default') ? def.default : null },
        ]),
      )
    : null

  if (spec.type === 'mark') {
    return Mark.create({
      name: spec.name,
      ...(spec.inclusive !== undefined ? { inclusive: spec.inclusive } : {}),
      ...(spec.excludes !== undefined ? { excludes: spec.excludes } : {}),
      ...(spec.keepOnSplit !== undefined ? { keepOnSplit: spec.keepOnSplit } : {}),
      ...(attrs ? { addAttributes: () => attrs } : {}),
      parseHTML: () => [{ tag: spec.name }],
      renderHTML: ({ HTMLAttributes }) => [spec.name, HTMLAttributes, 0],
    })
  }

  const inline = spec.inline === true
  const atom = spec.atom === true
  return Node.create({
    name: spec.name,
    group: spec.group ?? (inline ? 'inline' : 'block'),
    inline,
    atom,
    ...(spec.content !== undefined ? { content: spec.content } : (!atom ? { content: 'inline*' } : {})),
    ...(spec.selectable !== undefined ? { selectable: spec.selectable } : {}),
    ...(spec.draggable !== undefined ? { draggable: spec.draggable } : {}),
    ...(attrs ? { addAttributes: () => attrs } : {}),
    parseHTML: () => [{ tag: spec.name }],
    renderHTML: ({ HTMLAttributes }) => (atom ? [spec.name, HTMLAttributes] : [spec.name, HTMLAttributes, 0]),
  })
}

export function compileExtraExtensions(rawOrSpecs = config.extraExtensions) {
  const { specs, error } = Array.isArray(rawOrSpecs)
    ? parseExtraExtensions(rawOrSpecs)
    : parseExtraExtensions(rawOrSpecs)
  if (error) {
    throw new Error(error)
  }

  return specs.map((spec) => ({
    documentTypes: spec.documentTypes,
    extension: compileSingleExtension(spec),
  }))
}

export function extensionsForWithExtras(type, extraSpecs = config.extraExtensions, ...originals) {
  if (!Object.hasOwn(TYPES, type)) {
    throw new Error(`The hub has no TipTap schema for document type "${type}"`)
  }

  const extensions = TYPES[type]()
  for (const extension of OPTIONAL_MARKS[type] ?? []) {
    if (originals.some((document) => !marksIn(document, extension.name).next().done)) extensions.push(extension)
  }
  for (const entry of compileExtraExtensions(extraSpecs)) {
    if (entry.documentTypes.includes(type)) {
      extensions.push(entry.extension)
    }
  }
  return extensions
}

/** Activate optional marks only when one of the original documents uses them. */
export function extensionsFor(type, ...originals) {
  return extensionsForWithExtras(type, config.extraExtensions, ...originals)
}

function* marksIn(node, name) {
  for (const mark of Array.isArray(node?.marks) ? node.marks : []) {
    if (mark?.type === name) yield mark
  }
  for (const child of Array.isArray(node?.content) ? node.content : []) yield* marksIn(child, name)
}

export function checkReviewMarks(original) {
  for (const mark of marksIn(original, REVIEW_SUGGESTION)) {
    if (!isReviewMark(mark.attrs)) throw new RangeError('Invalid reviewSuggestion attributes')
  }
}

/**
 * The attributes of `input` (a TipTap JSON document) that `projection` — the same document
 * after a round trip through the hub's schema — no longer carries, as "type.attribute"
 * names (values are never listed). A `null`/missing attribute is not a loss, and the
 * comparison is by SET of "type, attribute, value": ProseMirror merges adjacent text nodes
 * and reorders marks, which changes neither.
 */
export function lostAttributes(input, projection) {
  const present = new Set(attributeEntries(projection).map(([key]) => key))
  const lost = new Set()

  for (const [key, label] of attributeEntries(input)) {
    if (!present.has(key)) {
      lost.add(label)
    }
  }

  return [...lost].sort()
}

function attributeEntries(node, found = []) {
  if (node === null || typeof node !== 'object') {
    return found
  }

  for (const item of [node, ...(Array.isArray(node.marks) ? node.marks : [])]) {
    for (const [name, value] of Object.entries(item?.attrs ?? {})) {
      if (value !== null && value !== undefined) {
        found.push([`${item.type}|${name}|${JSON.stringify(value)}`, `${item.type}.${name}`])
      }
    }
  }

  for (const child of Array.isArray(node.content) ? node.content : []) {
    attributeEntries(child, found)
  }

  return found
}
