<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Exceptions;

use Override;
use Packman\Attributes\Api;
use Packman\Errors\Data\ErrorDescriptor;
use Packman\Errors\Enums\ErrorCategory;
use Vaulter\Collaboration\Errors\CollaborationErrorCode;
use Vaulter\Collaboration\Revocation\PermissionVersion;
use Vaulter\Exceptions\Concerns\ProvidesProblemDetails;
use Vaulter\Exceptions\Contracts\ProblemException;
use Vaulter\Exceptions\VaulterException;

/**
 * A collaboration call fenced with an expected 4-tuple permission version (`pv`)
 * was rejected because drive, node, subject, or global effective permissions advanced.
 */
#[Api(since: '1.0')]
final class CollaborationPermissionsStaleException extends VaulterException implements ProblemException
{
    use ProvidesProblemDetails;

    public function __construct(
        public readonly PermissionVersion $expected,
        public readonly PermissionVersion $actual,
    ) {
        parent::__construct(sprintf(
            '[Vaulter] Collaboration permission versions are stale; expected (%d,%d,%d,%d), current (%d,%d,%d,%d).',
            $expected->drive,
            $expected->node,
            $expected->subject,
            $expected->global,
            $actual->drive,
            $actual->node,
            $actual->subject,
            $actual->global,
        ));
    }

    public function problemCode(): string
    {
        return 'collaboration_permissions_stale';
    }

    public function httpStatus(): int
    {
        return 409;
    }

    /**
     * @return array<string, mixed>
     */
    public function problemDetails(): array
    {
        return ['context' => [
            'expected' => $this->expected->toClaim(),
            'actual' => $this->actual->toClaim(),
        ]];
    }

    #[Override]
    public function errorDescriptor(): ErrorDescriptor
    {
        return new ErrorDescriptor(code: CollaborationErrorCode::PermissionsStale, category: ErrorCategory::Conflict, retryable: true);
    }
}
