<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Packman\Attributes\Api;
use Vaulter\Attributes\EventSpec;
use Vaulter\Events\Concerns\DescribesEvent;
use Vaulter\Events\EventTypeContract;

#[Api(since: '1.0')]
enum CommandEventType: string implements EventTypeContract
{
    use DescribesEvent;

    #[EventSpec(
        subject: 'node',
        data: ['document_id' => 'string', 'receipt_id' => 'string', 'generation' => 'int', 'position' => 'int', 'command_id?' => 'string'],
        activity: false,
        external: false,
        journal: null,
        description: 'A live collaboration command committed.',
    )]
    case Committed = 'collaboration.command_committed';

    #[EventSpec(
        subject: 'node',
        data: ['document_id' => 'string', 'command_id?' => 'string', 'rejection_code' => 'string', 'generation' => 'int'],
        activity: false,
        external: false,
        journal: null,
        description: 'A live collaboration command was rejected during settlement.',
    )]
    case Rejected = 'collaboration.command_rejected';
}
