<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Illuminate\Database\Connection;
use Illuminate\Support\Str;
use Packman\Attributes\Internal;
use Vaulter\Configuration\IdsOptions;

/** Validates tenant/host keys against the configured ID strategy and DB driver integer bounds. */
#[Internal]
final class HostKeyValidator
{
    private function __construct() {}

    public static function acceptsTenant(IdsOptions $ids, Connection $connection, string $tenant): bool
    {
        if (trim($tenant) === '' || strlen($tenant) > 64) {
            return false;
        }
        $kind = $ids->hostKeys;
        if ($kind === 'bigint') {
            $max = in_array($connection->getDriverName(), ['mysql', 'mariadb'], true)
                ? '18446744073709551615' : '9223372036854775807';

            return preg_match('/\A(?:0|[1-9][0-9]*)\z/', $tenant) === 1
                && (strlen($tenant) < strlen($max) || (strlen($tenant) === strlen($max) && strcmp($tenant, $max) <= 0));
        }

        return match ($kind) {
            'uuid' => Str::isUuid($tenant),
            'ulid' => Str::isUlid($tenant),
            default => true,
        };
    }
}
