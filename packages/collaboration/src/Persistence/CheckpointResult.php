<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Packman\Attributes\Api;

/**
 * A published checkpoint: the state version it holds (the next lease's checkpoint version) and whether it cleared the
 * pending marker. A marker of edits committed after the hub read the log stays set, and their updates stay in the log.
 */
#[Api]
final readonly class CheckpointResult
{
    public function __construct(
        public int $checkpointVersion,
        public bool $markerCleared,
        public ?string $revisionId = null,
    ) {}

    /** @return array{checkpoint_version: int, marker_cleared: bool, revision_id: string|null} */
    public function toArray(): array
    {
        return [
            'checkpoint_version' => $this->checkpointVersion,
            'marker_cleared' => $this->markerCleared,
            'revision_id' => $this->revisionId,
        ];
    }
}
