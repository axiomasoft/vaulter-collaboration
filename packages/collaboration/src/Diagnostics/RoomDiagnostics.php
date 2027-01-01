<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Diagnostics;

use Carbon\CarbonImmutable;
use Packman\Attributes\Api;

/**
 * Diagnostic snapshot of a document's current collaboration generation.
 */
#[Api]
final readonly class RoomDiagnostics
{
    public function __construct(
        public string $nodeId,
        public string $documentId,
        public int $generation,
        public string $protocol,
        public string $profile,
        public int $headSeq,
        public int $checkpointSeq,
        public int $checkpointVersion,
        public int $pendingUpdates,
        public int $tailBytes,
        public int $tailWireBytes,
        public ?CarbonImmutable $tailOldestAt,
        public ?CarbonImmutable $tailLatestAt,
        public bool $leased,
        public ?string $leaseOwner,
        public ?CarbonImmutable $leaseExpiresAt,
        public ?CarbonImmutable $drainRequestedAt,
        public bool $pending,
        public ?int $markedThroughSequence,
        public bool $draining,
        public ?string $driveId = null,
        public ?string $tenantId = null,
        public ?string $compactionRefusal = null,
        public ?CarbonImmutable $refusedAt = null,
        public int $refusalCount = 0,
        public ?int $refusedThroughSeq = null,
    ) {}

    /**
     * @return array{
     *     node_id: string,
     *     document_id: string,
     *     generation: int,
     *     protocol: string,
     *     profile: string,
     *     head_seq: int,
     *     checkpoint_seq: int,
     *     checkpoint_version: int,
     *     pending_updates: int,
     *     tail_bytes: int,
     *     tail_wire_bytes: int,
     *     tail_oldest_at: string|null,
     *     tail_latest_at: string|null,
     *     leased: bool,
     *     lease_owner: string|null,
     *     lease_expires_at: string|null,
     *     drain_requested_at: string|null,
     *     compaction_refusal: string|null,
     *     refused_at: string|null,
     *     refusal_count: int,
     *     refused_through_seq: int|null,
     *     pending: bool,
     *     marked_through_sequence: int|null,
     *     draining: bool
     * }
     */
    public function toArray(): array
    {
        return [
            'node_id' => $this->nodeId,
            'document_id' => $this->documentId,
            'generation' => $this->generation,
            'protocol' => $this->protocol,
            'profile' => $this->profile,
            'head_seq' => $this->headSeq,
            'checkpoint_seq' => $this->checkpointSeq,
            'checkpoint_version' => $this->checkpointVersion,
            'pending_updates' => $this->pendingUpdates,
            'tail_bytes' => $this->tailBytes,
            'tail_wire_bytes' => $this->tailWireBytes,
            'tail_oldest_at' => $this->tailOldestAt?->toIso8601ZuluString(),
            'tail_latest_at' => $this->tailLatestAt?->toIso8601ZuluString(),
            'leased' => $this->leased,
            'lease_owner' => $this->leaseOwner,
            'lease_expires_at' => $this->leaseExpiresAt?->toIso8601ZuluString(),
            'drain_requested_at' => $this->drainRequestedAt?->toIso8601ZuluString(),
            'compaction_refusal' => $this->compactionRefusal,
            'refused_at' => $this->refusedAt?->toIso8601ZuluString(),
            'refusal_count' => $this->refusalCount,
            'refused_through_seq' => $this->refusedThroughSeq,
            'pending' => $this->pending,
            'marked_through_sequence' => $this->markedThroughSequence,
            'draining' => $this->draining,
        ];
    }
}
