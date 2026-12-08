<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Revocation;

use Packman\Attributes\Api;

/**
 * The 4-vector of permission versions a room token was issued under, or the current vector of its scope:
 * the version of the drive (`drive:<id>`), the node (`node:<id>`), the subject (`subject:<type>:<id>`), and
 * every drive (`global`). A token or fenced request whose vector is older than the current one predates a
 * change of rights.
 */
#[Api]
final readonly class PermissionVersion
{
    public function __construct(
        public int $drive,
        public int $global,
        public int $node = 0,
        public int $subject = 0,
    ) {}

    /**
     * The `permissions_version` claim of a token or `pv` fence (`{drive, node, subject, global}` or legacy
     * `{drive, global}`), or null when malformed.
     */
    public static function fromClaim(mixed $claim): ?self
    {
        $claim = is_object($claim) ? get_object_vars($claim) : $claim;
        if (!is_array($claim)) {
            return null;
        }
        $count = count($claim);
        $drive = $claim['drive'] ?? null;
        $global = $claim['global'] ?? null;
        if ($count === 2 && array_key_exists('drive', $claim) && array_key_exists('global', $claim)) {
            return is_int($drive) && is_int($global) && $drive >= 0 && $global >= 0
                ? new self(drive: $drive, global: $global)
                : null;
        }
        if ($count === 4 && array_key_exists('drive', $claim) && array_key_exists('node', $claim)
            && array_key_exists('subject', $claim) && array_key_exists('global', $claim)) {
            $node = $claim['node'];
            $subject = $claim['subject'];

            return is_int($drive) && is_int($node) && is_int($subject) && is_int($global)
                && $drive >= 0 && $node >= 0 && $subject >= 0 && $global >= 0
                ? new self(drive: $drive, global: $global, node: $node, subject: $subject)
                : null;
        }

        return null;
    }

    /** @return array{drive: int, node: int, subject: int, global: int} */
    public function toClaim(): array
    {
        return ['drive' => $this->drive, 'node' => $this->node, 'subject' => $this->subject, 'global' => $this->global];
    }

    /** Whether a change of rights happened since this vector: any coordinate moved on. */
    public function olderThan(self $current): bool
    {
        return $this->drive < $current->drive
            || $this->node < $current->node
            || $this->subject < $current->subject
            || $this->global < $current->global;
    }
}
