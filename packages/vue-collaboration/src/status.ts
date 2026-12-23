import type {
  CollaborationEvidence as BaseCollaborationEvidence,
  CollaborationEvidenceStage,
  CollaborationStatus,
} from '@vaulter/vue'
import type { EnvelopeReceipt } from './envelope'

// What the editor may tell the user about saving. The ONLY thing that makes `saved` is the
// backend's ack of every local update (src/envelope.ts): a provider that is `synced` is at most
// `synchronized` (the hub has the changes in memory), never `saved`.

export interface StatusInput {
  /** The provider is connected and in sync with the hub. */
  synced: boolean
  /** Local updates without an ack. */
  pending: number
  /** An ack was received in this session (with `pending` 0 that was the ack of the last update). */
  acknowledged: boolean
  /** The queue failed (nack, overflow) or the session ended with an error. */
  failed: boolean
}

export function deriveStatus(input: StatusInput): CollaborationStatus {
  if (input.failed) {
    return 'error'
  }
  if (input.pending > 0) {
    return 'pending'
  }
  if (input.acknowledged) {
    return 'saved'
  }

  return input.synced ? 'synchronized' : 'pending'
}

export type DurabilityStage = CollaborationEvidenceStage

export interface CollaborationEvidence extends BaseCollaborationEvidence {
  readonly stage: DurabilityStage
  readonly connected: boolean
  readonly lastSyncedAt: string | null
  readonly lastPersistedAt: string | null
  readonly lastCheckpointedAt: string | null
  readonly lastCheckpointedRevisionId: string | null
  readonly localPendingCount: number
  readonly draftBytes: number
  readonly peerSeenCount: number
  readonly hubMode: 'buffered' | 'durable' | null
  readonly profile: 'standard' | 'strict' | null
  readonly stopReason: string | null
  readonly lastReceipt: EnvelopeReceipt | null
  readonly localSaved?: boolean
  readonly durableThrough?: number
}

export interface DurabilityEvidenceInput {
  synced: boolean
  pending: number
  acknowledged: boolean
  failed: boolean
  draftBytes: number
  hubMode: 'buffered' | 'durable' | null
  profile: 'standard' | 'strict' | null
  stopReason: string | null
  localClock: number
  syncedPeerClock: number
  ackedClock: number
  checkpointedClock: number
  peerSeenCount: number
  lastSyncedAt: string | null
  lastPersistedAt: string | null
  lastCheckpointedAt: string | null
  lastCheckpointedRevisionId: string | null
  lastReceipt: EnvelopeReceipt | null
  localSaved?: boolean
  durableThrough?: number
}

export function deriveDurabilityEvidence(input: DurabilityEvidenceInput): CollaborationEvidence {
  let stage: DurabilityStage
  if (input.failed) {
    stage = 'error'
  } else if (input.pending > 0) {
    stage = input.hubMode === 'buffered' && input.localClock > 0 && input.syncedPeerClock >= input.localClock
      ? 'synced_to_peers'
      : 'local_draft'
  } else if (input.draftBytes > 0 && !input.acknowledged) {
    stage = 'local_draft'
  } else if (
    input.lastCheckpointedAt !== null
    && input.lastCheckpointedRevisionId !== null
    && input.checkpointedClock >= input.ackedClock
  ) {
    stage = 'checkpointed_revision'
  } else if (input.acknowledged) {
    stage = 'persisted'
  } else if (input.synced) {
    stage = 'synced_to_peers'
  } else {
    stage = 'idle'
  }

  return Object.freeze({
    stage,
    connected: input.synced,
    lastSyncedAt: input.lastSyncedAt,
    lastPersistedAt: input.lastPersistedAt,
    lastCheckpointedAt: input.lastCheckpointedAt,
    lastCheckpointedRevisionId: input.lastCheckpointedRevisionId,
    localPendingCount: input.pending,
    draftBytes: input.draftBytes,
    peerSeenCount: input.peerSeenCount,
    hubMode: input.hubMode,
    profile: input.profile,
    stopReason: input.stopReason,
    lastReceipt: input.lastReceipt,
    localSaved: input.localSaved ?? false,
    durableThrough: input.durableThrough ?? 0,
  })
}
