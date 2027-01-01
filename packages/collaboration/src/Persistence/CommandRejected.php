<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Packman\Attributes\Api;
use Vaulter\Events\DomainEvent;
use Vaulter\ValueObjects\Events\EventScope;
use Vaulter\ValueObjects\Events\EventSubject;

#[Api(since: '1.0')]
final readonly class CommandRejected extends DomainEvent
{
    public function __construct(
        private CommandActor $scope,
        private string $documentId,
        private ?string $commandId,
        private string $rejectionCode,
        private int $generation,
        string $journalId,
    ) {
        parent::__construct($scope->principal, $journalId);
    }

    public function type(): CommandEventType
    {
        return CommandEventType::Rejected;
    }

    public function scope(): EventScope
    {
        return new EventScope($this->scope->tenant, $this->scope->driveId, 'collaboration');
    }

    public function subject(): EventSubject
    {
        return new EventSubject('node', $this->scope->resourceId);
    }

    /** @return array{document_id: string, command_id?: string, rejection_code: string, generation: int} */
    public function data(): array
    {
        $data = [
            'document_id' => $this->documentId,
            'rejection_code' => $this->rejectionCode,
            'generation' => $this->generation,
        ];
        if ($this->commandId !== null) {
            $data['command_id'] = $this->commandId;
        }

        return $data;
    }
}
