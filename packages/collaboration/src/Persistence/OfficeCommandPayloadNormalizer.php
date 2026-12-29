<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Packman\Attributes\Internal;
use Vaulter\Collaboration\Contracts\CommandPayloadNormalizer;

/**
 * Default command payload normalizer: converts legacy Office newline-delimited JSON mark
 * signatures inside `intent.preconditions[].expected_block.content[].marks` into arrays for
 * the Hub while leaving the stored durable fingerprint untouched for replay.
 */
#[Internal]
final readonly class OfficeCommandPayloadNormalizer implements CommandPayloadNormalizer
{
    /**
     * @param  array<string, mixed> $command
     * @return array<string, mixed>
     */
    public function normalize(array $command): array
    {
        if (!is_array($command['intent'] ?? null) || !is_array($command['intent']['preconditions'] ?? null)) {
            return $command;
        }

        foreach ($command['intent']['preconditions'] as &$condition) {
            if (!is_array($condition) || !is_array($condition['expected_block'] ?? null) || !is_array($condition['expected_block']['content'] ?? null)) {
                continue;
            }
            // Older Office intents store canonical mark signatures in the block identity.
            // Convert the copy sent to the Hub so the durable fingerprint still supports replay.
            foreach ($condition['expected_block']['content'] as &$child) {
                if (is_array($child) && is_string($child['marks'] ?? null)) {
                    $child['marks'] = $child['marks'] === '' ? [] : array_map(
                        static fn (string $mark): mixed => json_decode($mark, true, flags: JSON_THROW_ON_ERROR),
                        explode("\n", $child['marks']),
                    );
                }
            }
            unset($child);
        }
        unset($condition);

        return $command;
    }
}
