<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Review;

use Packman\Attributes\Api;
use Packman\Attributes\Internal;

/** A candidate is display data. Only the callback in ReviewCheckpoints::accept can open a review. */
#[Api]
final readonly class ReviewCheckpoint
{
    #[Internal]
    public function __construct(
        public ReviewTarget $target,
        public string $status,
        public ?int $coveredThrough = null,
        public ?int $stateVersion = null,
        public ?string $revisionId = null,
    ) {}

    /** @return array<string, string|int|null> */
    public function toArray(): array
    {
        return [
            'node_id' => $this->target->nodeId,
            'generation' => $this->target->generation,
            'confirmed_sequence' => $this->target->sequence,
            'status' => $this->status,
            'covered_through' => $this->coveredThrough,
            'state_version' => $this->stateVersion,
            'revision_id' => $this->revisionId,
        ];
    }
}
