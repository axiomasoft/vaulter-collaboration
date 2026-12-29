<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Contracts;

use Packman\Attributes\Spi;
use Packman\Attributes\SpiKind;

/**
 * Normalizes a queued collaboration command payload before it is delivered to the Hub.
 *
 * Allows document-type modules or hosts to transform legacy or module-specific intent
 * representations without coupling the hub command controller to a single document schema.
 */
#[Spi(kind: SpiKind::Implement, since: '1.0')]
interface CommandPayloadNormalizer
{
    /**
     * @param  array<string, mixed> $command
     * @return array<string, mixed>
     */
    public function normalize(array $command): array;
}
