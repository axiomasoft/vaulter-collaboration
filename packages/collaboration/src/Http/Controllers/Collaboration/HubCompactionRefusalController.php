<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Http\Controllers\Collaboration;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\Http\Support\HubProtocol;
use Vaulter\Collaboration\Persistence\CompactionLeases;

#[Internal]
final readonly class HubCompactionRefusalController
{
    public function __construct(private CompactionLeases $leases) {}

    public function __invoke(Request $request): JsonResponse
    {
        HubProtocol::require($request);
        $node = $request->json('document');
        $generation = $request->json('generation');
        $token = $request->json('lease_token');
        if ((!is_int($node) && (!is_string($node) || $node === ''))
            || !is_int($generation) || $generation < 0 || !is_string($token) || $token === ''
            || $request->json('reason') !== 'projection_loss') {
            throw ValidationException::withMessages(['refusal' => ['Expected document, generation, lease_token and reason projection_loss.']]);
        }

        $this->leases->refuseProjection($node, $generation, $token);

        return HubProtocol::mark(new JsonResponse(['recorded' => true]));
    }
}
