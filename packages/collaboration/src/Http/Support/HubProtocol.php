<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Http\Support;

use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;
use JsonException;
use Packman\Attributes\Internal;
use Symfony\Component\HttpFoundation\Response;
use Vaulter\Collaboration\Exceptions\CollaborationProtocolMismatchException;
use Vaulter\Collaboration\Revocation\PermissionVersion;

/**
 * The version of the hub ↔ backend protocol a hub call speaks (header `X-Vaulter-Collab-Protocol`). Every hub route
 * requires protocol 2 — a call without the header or with another version is refused before anything is read — and
 * every answer repeats the header.
 */
#[Internal]
final class HubProtocol
{
    public const string HEADER = 'X-Vaulter-Collab-Protocol';

    public const int VERSION = 2;

    /** @throws CollaborationProtocolMismatchException when the call does not speak protocol 2 */
    public static function require(Request $request): void
    {
        if (self::presented($request) !== (string) self::VERSION) {
            throw new CollaborationProtocolMismatchException(self::presented($request), self::VERSION);
        }
    }

    /**
     * @template T of Response
     *
     * @param  T $response
     * @return T
     */
    public static function mark(Response $response): Response
    {
        $response->headers->set(self::HEADER, (string) self::VERSION);

        return $response;
    }

    /**
     * Parse an optional caller-supplied 4-tuple permissions version fence (`pv` / `expected_pv` /
     * `X-Vaulter-Permissions-Version`). Missing returns null; present-but-malformed throws 422.
     *
     * @throws ValidationException
     */
    public static function permissionsVersion(Request $request): ?PermissionVersion
    {
        $raw = $request->input('pv') ?? $request->input('expected_pv');
        if ($raw === null) {
            $header = $request->headers->get('X-Vaulter-Permissions-Version');
            if (is_string($header) && trim($header) !== '') {
                try {
                    $raw = json_decode($header, true, flags: JSON_THROW_ON_ERROR);
                } catch (JsonException) {
                    throw ValidationException::withMessages(['pv' => ['Invalid permissions_version header JSON.']]);
                }
            }
        }
        if ($raw === null) {
            return null;
        }
        $version = PermissionVersion::fromClaim($raw);
        if (!$version instanceof PermissionVersion) {
            throw ValidationException::withMessages(['pv' => ['The permissions_version fence must be a 4-tuple {drive, node, subject, global}.']]);
        }

        return $version;
    }

    private static function presented(Request $request): ?string
    {
        $value = $request->headers->get(self::HEADER);

        return is_string($value) && trim($value) !== '' ? trim($value) : null;
    }
}
