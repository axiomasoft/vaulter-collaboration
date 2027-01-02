<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Packman\Attributes\Api;
use Packman\Errors\Data\ErrorDescriptor;
use Packman\Errors\Enums\ErrorCategory;
use Vaulter\Collaboration\Errors\CollaborationErrorCode;
use Vaulter\Exceptions\Concerns\ProvidesProblemDetails;
use Vaulter\Exceptions\Contracts\ProblemException;
use Vaulter\Exceptions\VaulterException;

#[Api]
final class RoomWriteConflict extends VaulterException implements ProblemException
{
    use ProvidesProblemDetails;

    public readonly string $reason;

    public function __construct(RoomConflictReason|string $reason, private readonly ?LogSnapshot $replay = null)
    {
        $this->reason = $reason instanceof RoomConflictReason ? $reason->value : $reason;
        parent::__construct('The collaboration room refused the operation ('.$this->reason.').');
    }

    public function reasonEnum(): ?RoomConflictReason
    {
        return RoomConflictReason::tryFrom($this->reason);
    }

    public function problemCode(): string
    {
        return 'collaboration_room_conflict';
    }

    public function httpStatus(): int
    {
        return 409;
    }

    public function problemDetails(): array
    {
        $context = ['reason' => $this->reason];
        if ($this->replay !== null) {
            $context['replay'] = array_intersect_key(
                $this->replay->toHubPayload(),
                array_flip(['generation', 'state_format', 'checkpoint', 'checkpoint_seq', 'head_seq', 'tail']),
            );
        }

        return ['context' => $context];
    }

    public function errorDescriptor(): ErrorDescriptor
    {
        return new ErrorDescriptor(code: CollaborationErrorCode::RoomConflict, category: ErrorCategory::Conflict, retryable: true);
    }
}
