<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Http\Support;

use Illuminate\Auth\AuthenticationException;
use Illuminate\Http\Request;
use Illuminate\Routing\Middleware\ThrottleRequests;
use Packman\Attributes\Internal;
use Symfony\Component\HttpFoundation\Response;

/**
 * The answer to a hub call whose signature does not verify: 401 within the per-IP `vaulter-public` rate, 429 above it.
 * Only refused calls spend that rate. A verified hub call never does, because one hub is one IP that carries the edits
 * of every room, and it must not be locked out by strangers that share its address (a proxy).
 */
#[Internal]
final readonly class RefusedHubCall
{
    public const string LIMITER = 'vaulter-public';

    public function __construct(private ThrottleRequests $throttle) {}

    /** Never returns normally: it throws the 401, or the 429 when the rate is spent. */
    public function refuse(Request $request, string $message): Response
    {
        return $this->throttle->handle(
            $request,
            static fn (): never => throw new AuthenticationException($message),
            self::LIMITER,
        );
    }
}
