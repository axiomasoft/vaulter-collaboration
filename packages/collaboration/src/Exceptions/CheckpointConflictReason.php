<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Exceptions;

use Packman\Attributes\Api;

#[Api(since: '1.0')]
enum CheckpointConflictReason: string
{
    case Lease = 'lease';
    case Coverage = 'coverage';
    case Version = 'checkpoint_version';
}
