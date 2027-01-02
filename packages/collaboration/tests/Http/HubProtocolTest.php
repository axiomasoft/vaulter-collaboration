<?php

declare(strict_types=1);

use Illuminate\Database\Connection;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;
use Vaulter\Collaboration\CollaborationCallResolver;
use Vaulter\Collaboration\Exceptions\CheckpointConflictReason;
use Vaulter\Collaboration\Exceptions\CollaborationCheckpointConflictException;
use Vaulter\Collaboration\Exceptions\CollaborationUpdateTooLargeException;
use Vaulter\Collaboration\Http\Support\HubProtocol;
use Vaulter\Collaboration\Persistence\HostKeyValidator;
use Vaulter\Collaboration\Persistence\RoomConflictReason;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Configuration\IdsOptions;

it('rejects malformed X-Vaulter-Permissions-Version headers and accepts valid 4-tuples', function (string $header): void {
    $request = Request::create('/collaboration/hub/load', 'POST');
    $request->headers->set('X-Vaulter-Permissions-Version', $header);

    expect(fn (): mixed => HubProtocol::permissionsVersion($request))->toThrow(ValidationException::class);
})->with([
    'invalid json' => ['{bad'],
    'three tuple' => ['{"drive":1,"node":2,"global":3}'],
    'negative counter' => ['{"drive":-1,"node":0,"subject":0,"global":0}'],
]);

it('decodes bounded base64 safely and preserves raw whitespace in signedJson', function (): void {
    expect(HubProtocol::decodeBoundedBase64(base64_encode('hello'), 10, 'payload', 'bad'))->toBe('hello');
    expect(fn (): string => HubProtocol::decodeBoundedBase64('***', 10, 'payload', 'bad'))->toThrow(ValidationException::class);
    expect(fn (): string => HubProtocol::decodeBoundedBase64(base64_encode(str_repeat('a', 11)), 10, 'payload', 'bad'))
        ->toThrow(CollaborationUpdateTooLargeException::class);

    $raw = json_encode(['content' => ['text' => '  keep spaces  ']], JSON_THROW_ON_ERROR);
    $request = Request::create('/collaboration/hub/checkpoint', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: $raw);
    expect(HubProtocol::signedJson($request)['content']['text'] ?? null)->toBe('  keep spaces  ');
});

it('signs outbound PHP-to-Hub headers with both v1 and v2 signatures', function (): void {
    $headers = CollaborationCallResolver::phpToHubHeaders('{"ok":true}', 'secret-value', '/control', 1700000000);

    expect($headers[CollaborationCallResolver::TIMESTAMP_HEADER])->toBe('1700000000')
        ->and($headers[CollaborationCallResolver::SIGNATURE_HEADER])->toBe(CollaborationCallResolver::signature('{"ok":true}', 'secret-value', 1700000000))
        ->and($headers[CollaborationCallResolver::SIGNATURE_V2_HEADER])->toBe(CollaborationCallResolver::signatureV2('{"ok":true}', 'secret-value', 1700000000, 'php-to-hub', 'POST', '/control'));
});

it('validates bigint tenant key bounds per SQL driver', function (): void {
    $pg = Mockery::mock(Connection::class);
    $pg->shouldReceive('getDriverName')->andReturn('pgsql');
    $mysql = Mockery::mock(Connection::class);
    $mysql->shouldReceive('getDriverName')->andReturn('mysql');
    $ids = new IdsOptions(hostKeys: 'bigint');

    expect(HostKeyValidator::acceptsTenant($ids, $pg, '9223372036854775807'))->toBeTrue()
        ->and(HostKeyValidator::acceptsTenant($ids, $pg, '9223372036854775808'))->toBeFalse()
        ->and(HostKeyValidator::acceptsTenant($ids, $mysql, '18446744073709551615'))->toBeTrue()
        ->and(HostKeyValidator::acceptsTenant($ids, $mysql, '18446744073709551616'))->toBeFalse()
        ->and(HostKeyValidator::acceptsTenant($ids, $pg, '-1'))->toBeFalse();
});

it('preserves string compatibility while exposing enum accessors on conflict exceptions', function (): void {
    $room = new RoomWriteConflict(RoomConflictReason::BaseMoved);
    expect($room->reason)->toBe('base_moved')
        ->and($room->reasonEnum())->toBe(RoomConflictReason::BaseMoved);

    $custom = new RoomWriteConflict('custom_reason');
    expect($custom->reason)->toBe('custom_reason')
        ->and($custom->reasonEnum())->toBeNull();

    $cp = new CollaborationCheckpointConflictException(CheckpointConflictReason::Version);
    expect($cp->reason)->toBe(CollaborationCheckpointConflictException::VERSION)
        ->and($cp->reasonEnum())->toBe(CheckpointConflictReason::Version);
});
