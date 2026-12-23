<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use InvalidArgumentException;
use Packman\Attributes\Api;

/**
 * Immutable cursor separating document stateVersion from journal coordinates
 * (generation, headSeq, checkpointSeq). Never substitutes stateVersion for headSeq
 * and guarantees monotonic ACK semantics.
 */
#[Api]
final readonly class CommittedCursor
{
    public function __construct(
        public int $stateVersion,
        public int $generation,
        public int $headSeq,
        public int $checkpointSeq,
    ) {
        if ($this->stateVersion < 0) {
            throw new InvalidArgumentException('stateVersion must be non-negative.');
        }
        if ($this->generation < 0) {
            throw new InvalidArgumentException('generation must be non-negative.');
        }
        if ($this->checkpointSeq < 0) {
            throw new InvalidArgumentException('checkpointSeq must be non-negative.');
        }
        if ($this->headSeq < $this->checkpointSeq) {
            throw new InvalidArgumentException('headSeq must be greater than or equal to checkpointSeq.');
        }
    }

    public static function fromSnapshot(LogSnapshot $snapshot): self
    {
        return new self(
            stateVersion: $snapshot->stateVersion,
            generation: $snapshot->generation,
            headSeq: $snapshot->headSeq,
            checkpointSeq: $snapshot->checkpointSeq,
        );
    }

    /**
     * Apply a monotonic ACK for the same generation.
     * A repeated or older position ACK is a no-op and returns this instance unchanged.
     */
    public function acknowledge(
        int $generation,
        int $seq,
        ?int $checkpointSeq = null,
        ?int $stateVersion = null,
    ): self {
        if ($generation !== $this->generation) {
            throw new InvalidArgumentException(sprintf(
                'Cannot acknowledge generation %d for cursor on generation %d.',
                $generation,
                $this->generation,
            ));
        }

        // Monotonic ACK: stale or repeated position does not change state.
        if ($seq <= $this->headSeq) {
            return $this;
        }

        $nextCheckpoint = $checkpointSeq === null
            ? $this->checkpointSeq
            : max($this->checkpointSeq, min($checkpointSeq, $seq));

        $nextStateVersion = $stateVersion === null
            ? $this->stateVersion
            : max($this->stateVersion, $stateVersion);

        return new self(
            stateVersion: $nextStateVersion,
            generation: $this->generation,
            headSeq: $seq,
            checkpointSeq: $nextCheckpoint,
        );
    }

    public function hasCheckpoint(): bool
    {
        return $this->checkpointSeq > 0;
    }

    public function pendingTailCount(): int
    {
        return $this->headSeq - $this->checkpointSeq;
    }

    /**
     * @return array{state_version: int, generation: int, head_seq: int, checkpoint_seq: int}
     */
    public function toArray(): array
    {
        return [
            'state_version' => $this->stateVersion,
            'generation' => $this->generation,
            'head_seq' => $this->headSeq,
            'checkpoint_seq' => $this->checkpointSeq,
        ];
    }
}
