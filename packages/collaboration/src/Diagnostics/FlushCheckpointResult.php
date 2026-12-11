<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Diagnostics;

use Packman\Attributes\Api;

/**
 * Outcome of requesting and waiting for a document generation checkpoint flush.
 */
#[Api]
final readonly class FlushCheckpointResult
{
    public function __construct(
        public string $nodeId,
        public bool $settled,
        public bool $drainRequested,
        public bool $wakeupDispatched,
        public int $generation,
        public int $checkpointVersion,
        public ?int $markedThroughSequence,
        public int $deadlineSeconds,
        public string $reason,
    ) {}

    /**
     * @return array{
     *     node_id: string,
     *     settled: bool,
     *     drain_requested: bool,
     *     wakeup_dispatched: bool,
     *     generation: int,
     *     checkpoint_version: int,
     *     marked_through_sequence: int|null,
     *     deadline_seconds: int,
     *     reason: string
     * }
     */
    public function toArray(): array
    {
        return [
            'node_id' => $this->nodeId,
            'settled' => $this->settled,
            'drain_requested' => $this->drainRequested,
            'wakeup_dispatched' => $this->wakeupDispatched,
            'generation' => $this->generation,
            'checkpoint_version' => $this->checkpointVersion,
            'marked_through_sequence' => $this->markedThroughSequence,
            'deadline_seconds' => $this->deadlineSeconds,
            'reason' => $this->reason,
        ];
    }
}
