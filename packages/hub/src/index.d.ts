import type { Doc } from 'yjs'
import type { Server, Configuration } from '@hocuspocus/server'

export type JsonValue =
  | null | boolean | number | string
  | readonly JsonValue[] | { readonly [key: string]: JsonValue }
export type JsonObject = { readonly [key: string]: JsonValue }

export interface HostProjectionContext {
  readMapRoot(name: string, allowedRoots: readonly string[]): ReadonlyMap<string, unknown>
}

export interface HostDocumentProjection {
  readonly documentType: string
  readonly schemaVersion: number
  readonly stateFormat: 'yjs-update-v2'
  seed(doc: Doc, snapshot: JsonObject): void
  project(doc: Doc, context: HostProjectionContext): JsonObject
}

export interface DocumentProjectionCodec {
  readonly schemaVersion?: number
  readonly stateFormat?: 'yjs-update-v2'
  seed(doc: Doc, snapshot: JsonObject): void
  project(doc: Doc, context: HostProjectionContext): JsonObject
}

export interface JsonMapProjectionOptions {
  readonly documentType: string
  readonly schemaVersion?: number
  readonly stateFormat?: 'yjs-update-v2'
  readonly rootName?: string
  readonly validate?: ((snapshot: JsonObject) => boolean | void) | null
}

export interface RegisterDocumentProjectionOptions {
  readonly replace?: boolean
}

export function createJsonMapProjection(options: JsonMapProjectionOptions): HostDocumentProjection
export function registerDocumentProjection(
  documentType: string,
  codec: DocumentProjectionCodec,
  options?: RegisterDocumentProjectionOptions,
): () => boolean
export function registeredDocumentProjections(): readonly HostDocumentProjection[]

export interface HubProjectionOptions {
  readonly documentProjections?: readonly HostDocumentProjection[]
}

export type HubHooks = Pick<Configuration,
  'onConnect' | 'onAuthenticate' | 'connected' | 'beforeHandleMessage' | 'onLoadDocument'
  | 'afterLoadDocument' | 'onStateless' | 'onDisconnect' | 'afterUnloadDocument'> & {
  persistence: unknown
  limits: unknown
  revocation: unknown
  isFenced(documentName: string): boolean
}

export function createHooks(options?: HubProjectionOptions & {
  backend?: object
  log?: object
  conf?: object
  persistence?: object
  backendOptions?: object
  draining?: () => boolean
  limits?: object
  revocation?: object
  revocationOptions?: object
}): HubHooks
export function buildServer(options?: HubProjectionOptions & {
  hooks?: HubHooks
  backend?: object
  draining?: () => boolean
  redisClients?: unknown[]
}): Promise<Server>
export function boot(options?: HubProjectionOptions & {
  processRef?: object
  exit?: (code: number) => void
}): Promise<Server>
export function buildExtensions(options?: { redisClients?: unknown[] }): Promise<Configuration['extensions']>
export const onConnect: Configuration['onConnect']
export const CLIENT_PROTOCOL: 2
export const DOCUMENT_GONE: Readonly<{ code: 4404, reason: 'document_gone' }>
export const DRAINING: Readonly<{ code: 4503, reason: 'draining' }>
export const EPOCH_CHANGED: Readonly<{ code: 4409, reason: 'epoch_changed' }>
export const FORBIDDEN: Readonly<{ code: 4403, reason: 'forbidden' }>
export const TOKEN_EXPIRED: Readonly<{ code: 4001, reason: 'Collaboration token expired' }>
export function closeRoom(instance: object, documentName: string, close: { code: number, reason: string }): number
export function decodeTokenClaims(token: unknown): Record<string, unknown> | null
export function decodeTokenExpiry(token: unknown): number | null
export function armExpiryTimer(connection: object, exp: number | null): void
export function readClientProtocol(requestParameters: object): 1 | 2
export function websocketOptions(): { maxPayload: number, perMessageDeflate: false }
