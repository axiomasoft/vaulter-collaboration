<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Review;

use Illuminate\Support\Str;
use InvalidArgumentException;
use Packman\Attributes\Api;

/** Immutable position recorded by the host together with its review request ID. */
#[Api]
final readonly class ReviewTarget
{
    public function __construct(
        public string $nodeId,
        public int $generation,
        public int $sequence,
        public string $updateId,
        public string $sha256,
        public ?string $requestId = null,
    ) {
        if ($nodeId === '' || $requestId === '' || $generation < 0 || $sequence < 1
            || !Str::isUuid($updateId) || preg_match('/^[a-f0-9]{64}$/iD', $sha256) !== 1) {
            throw new InvalidArgumentException('Invalid review acknowledgement.');
        }
    }
}
