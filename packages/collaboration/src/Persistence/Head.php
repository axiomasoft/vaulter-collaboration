<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Illuminate\Support\Carbon;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\Configuration\CollaborationOptions;

/**
 * One head row of the update log (v_collaboration_heads): the last committed sequence of a document generation (HS),
 * the sequence and state version its last checkpoint covers (CS, CV), the compaction lease, the drain request and the
 * time the generation was closed.
 */
#[Internal]
final readonly class Head
{
    public function __construct(
        public string $documentId,
        public int $generation,
        public string $protocol,
        public int $headSeq,
        public int $checkpointSeq,
        public int $checkpointVersion,
        public ?string $leaseToken,
        public ?string $leaseOwner,
        public ?Carbon $leaseExpiresAt,
        public ?int $leaseThroughSeq,
        public ?Carbon $drainRequestedAt,
        public ?Carbon $retiredAt,
        public string $profile,
        public int $ownerFence,
        public ?string $ownerId,
        public ?Carbon $ownerExpiresAt,
        public int $tailBytes,
        public int $tailWireBytes,
        public ?Carbon $tailOldestAt,
        public ?Carbon $tailLatestAt,
        public ?string $receiptFloor,
        public ?string $compactionRefusal,
        public ?Carbon $refusedAt,
        public int $refusalCount,
        public ?int $refusedThroughSeq,
        public bool $leaseRefused,
    ) {}

    /** Whether a compaction lease holds the generation at `$now`. */
    public function leased(Carbon $now): bool
    {
        return $this->leaseToken !== null && $this->leaseThroughSeq !== null
            && $this->leaseExpiresAt !== null && $this->leaseExpiresAt->greaterThan($now);
    }

    /** Whether `$token` is the lease that holds the generation at `$now`. */
    public function heldBy(string $token, Carbon $now): bool
    {
        return $this->leased($now) && hash_equals((string) $this->leaseToken, $token);
    }

    /** @return array{owner_fence: int, owner_expires_at: string|null, head_seq: int} */
    public function leaseSummary(): array
    {
        return [
            'owner_fence' => $this->ownerFence,
            'owner_expires_at' => $this->ownerExpiresAt?->toISOString(),
            'head_seq' => $this->headSeq,
        ];
    }

    /** Whether the uncheckpointed log reached a compaction trigger at `$now`. */
    public function isCompactionDue(CollaborationOptions $config, Carbon $now): bool
    {
        $strict = $this->profile === 'strict';
        $updatesThreshold = $strict ? $config->strictCompactionTriggerUpdates() : $config->compactionTriggerUpdates();
        if ($this->headSeq - $this->checkpointSeq >= $updatesThreshold) {
            return true;
        }

        $triggerTime = $strict ? $this->tailLatestAt : $this->tailOldestAt;
        $bytesThreshold = $strict ? $config->strictCompactionTriggerBytes() : $config->compactionTriggerBytes();
        $ageThreshold = $strict ? $config->strictCompactionTriggerAge() : $config->compactionTriggerAge();

        return $this->tailBytes >= $bytesThreshold
            || ($triggerTime !== null && $triggerTime->lessThanOrEqualTo($now->copy()->subSeconds($ageThreshold)));
    }
}
