<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Packman\Attributes\Api;

#[Api(since: '1.0')]
enum RoomConflictReason: string
{
    case OwnerBusy = 'owner_busy';
    case StaleOwner = 'stale_owner';
    case BaseMoved = 'base_moved';
    case StrictProfileRequired = 'strict_profile_required';
    case StrictHubRequired = 'strict_hub_required';
    case ClientIdConflict = 'client_id_conflict';
    case ClientIdsExhausted = 'client_ids_exhausted';
    case InvalidIntent = 'invalid_intent';
    case KeyConflict = 'key_conflict';
    case KeyExpired = 'key_expired';
    case ProjectionBehind = 'projection_behind';
    case GenerationChanged = 'generation_changed';
    case SchemaChanged = 'schema_changed';
    case UnknownCommand = 'unknown_command';
    case EvidenceUnavailable = 'evidence_unavailable';
    case ResourceUnavailable = 'resource_unavailable';
    case UnsupportedProtocol = 'unsupported_protocol';
    case UnsupportedBinding = 'unsupported_binding';
    case InvalidTenant = 'invalid_tenant';
    case InvalidRecoveryBatch = 'invalid_recovery_batch';
    case JournalFull = 'journal_full';
    case CheckpointMoved = 'checkpoint_moved';
}
