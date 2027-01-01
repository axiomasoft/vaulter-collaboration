// Adapter for @vaulter/vue
export { createCollaborationAdapter, limitCollaborationUndo } from './adapter'
export type {
  CreateCollaborationAdapterOptions,
  VueCollaborationAdapter,
  VueCollaborationHandle,
} from './adapter'

// Update envelopes, the bounded queue and acks (protocol 2, client side)
export {
  DEFAULT_MAX_QUEUED_BYTES,
  DEFAULT_MAX_QUEUED_UPDATES,
  ENVELOPE_PROTOCOL,
  createEnvelopeQueue,
  fromBase64,
  toBase64,
  uuidV4,
} from './envelope'
export type {
  EnvelopeFailure,
  EnvelopeQueue,
  EnvelopeQueueOptions,
  EnvelopeReceipt,
  EnvelopeTransport,
  UpdateSource,
} from './envelope'
export { sha256Hex } from './sha256'

// Save status & 4-stage durability evidence
export { deriveDurabilityEvidence, deriveStatus } from './status'
export type {
  CollaborationEvidence,
  DurabilityEvidenceInput,
  DurabilityStage,
  StatusInput,
} from './status'

// Retired-generation draft recovery
export { extractDraftText, inspectDraft, materializeDraftDoc } from './draft'
export type { CollaborationDraftPreview } from './draft'
export { computeDurableThrough, createIndexedDbDraftStore, draftBranchKeyTuple } from './draft-store'
export type {
  DraftBranchKey,
  DraftBranchKeyTuple,
  DraftBranchScope,
  DraftEnvelopeRecord,
  DraftStore,
  DraftStoreAck,
  DraftStoreResult,
} from './draft-store'

// Composable
export { CollaborationCancelledError, useCollaboration } from './useCollaboration'
export type {
  CollaborationDraft,
  CollaborationIssue,
  CollaborationOverlayEvent,
  DraftPersistenceOptions,
  EnvelopeSettings,
  UseCollaborationOptions,
  UseCollaborationReturn,
} from './useCollaboration'

// Session + transport
export { CollaborationCompatibilityError } from './compatibility'
export { fetchCollaborationSession } from './session'
export type { CollaborationOptions, ResolvedCollaborationSession } from './session'
export {
  EPOCH_CHANGED_CODE,
  EPOCH_CHANGED_REASON,
  FORBIDDEN_CODE,
  FORBIDDEN_REASON,
  STORE_REFUSED_CODE,
  STORE_REFUSED_REASON,
  TOKEN_EXPIRED_CODE,
  TOKEN_EXPIRED_REASON,
  openCollaborationTransport,
  sessionEnd,
} from './transport'
export type {
  AwarenessLike,
  CollaborationEnd,
  CollaborationProviderHandle,
  CollaborationTransportHandle,
  CollaborationTransportOptions,
  Collaborator,
} from './transport'

export { CollaborationRecoveryPanel, type DraftRecoveryHost } from './recoveryPanel'
export { ReviewCheckpointPanel, type ReviewCheckpoint } from './reviewCheckpoint'
export { CheckpointStatusCard, type CheckpointCard } from './checkpointCard'
