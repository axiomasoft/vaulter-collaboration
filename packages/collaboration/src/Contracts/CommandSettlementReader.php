<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Contracts;

use Packman\Attributes\Api;
use Vaulter\Collaboration\Persistence\CommandActor;

#[Api(since: '1.0')]
interface CommandSettlementReader
{
    /**
     * Rechecks access and reads terminal metadata even after replay expires.
     * Returns null for a running or unknown command in the supplied scope.
     *
     * @return array{document_id: string, command_id: string, state: 'committed'|'rejected', generation: int, receipt_id: ?string, rejection_code: ?string, to_seq: ?int}|null
     */
    public function settlement(CommandActor $scope, string $key): ?array;
}
