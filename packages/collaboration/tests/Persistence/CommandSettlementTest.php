<?php

declare(strict_types=1);

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Vaulter\Collaboration\Contracts\CommandSettlementReader;
use Vaulter\Collaboration\Persistence\CommandActor;
use Vaulter\Collaboration\Persistence\CommandCommitted;
use Vaulter\Collaboration\Persistence\CommandEventType;
use Vaulter\Collaboration\Persistence\CommandJournal;
use Vaulter\Collaboration\Persistence\CommandRejected;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Configuration\DatabaseOptions;
use Vaulter\Contracts\Observability\TraceRecorder;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\Events\EventCatalog;
use Vaulter\Observability\OtlpOpenTelemetryTraceRecorder;
use Vaulter\Support\Identity;
use Vaulter\ValueObjects\Access\Actor;

it('registers the command event contracts and accepts legacy committed payloads', function (): void {
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', 'drive', 'node');
    $legacy = new CommandCommitted($scope, 'doc', 'receipt', 1, 2);
    $rejected = new CommandRejected($scope, 'doc', 'cmd', 'edit_revoked', 1, 'row');
    $catalog = app(EventCatalog::class);
    expect($catalog->get('collaboration.command_committed'))->toBe($legacy->type())
        ->and($catalog->get('collaboration.command_rejected'))->toBe($rejected->type())
        ->and($legacy->data())->toBe(['document_id' => 'doc', 'receipt_id' => 'receipt', 'generation' => 1, 'position' => 2])
        ->and($legacy->type()->spec()->requiredKeys())->toBe(array_keys($legacy->data()))
        ->and($rejected->type()->spec()->requiredKeys())->toBe(['document_id', 'rejection_code', 'generation'])
        ->and($rejected->type()->spec()->allowedKeys())->toEqualCanonicalizing(array_keys($rejected->data()))
        ->and($rejected->sequence())->toBeNull()
        ->and($rejected->isExternal())->toBeFalse();
});

it('records one traced settlement and exposes only scoped terminal metadata', function (?string $reject): void {
    Hub::configure();
    config()->set('vaulter.observability.tracing.enabled', true);
    app()->instance(TraceRecorder::class, new OtlpOpenTelemetryTraceRecorder);
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $doc = app(CollaborativeState::class)->lock(Identity::stringify($node->getKey()));
        app(RoomOwnership::class)->selectProfile($doc, strict: true);
        app(RoomOwnership::class)->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, Identity::stringify($node->getKey()));
    $journal = app(CommandJournal::class);
    $reader = app(CommandSettlementReader::class);
    $parent = '00-0123456789abcdef0123456789abcdef-89abcdef01234567-01';
    $row = $journal->register($scope, 'cmd', (string) Str::uuid(), hash('sha256', 'proposal'), 0, 1, 0, ['secret' => 'private'], $parent);
    expect($reader->settlement($scope, 'cmd'))->toBeNull();
    $settle = fn () => $journal->settle(Identity::stringify($row['id']), $owner, 1, 0, 0, Identity::stringify($row['fingerprint']), [], [], $reject);
    expect(fn () => $db->transaction(function () use ($settle): void {
        $settle();
        throw new RuntimeException('rollback settlement');
    }))->toThrow(RuntimeException::class, 'rollback settlement');
    expect($reader->settlement($scope, 'cmd'))->toBeNull();

    $result = $settle();
    expect($settle())->toBe($result);

    $type = $reject === null ? CommandEventType::Committed : CommandEventType::Rejected;
    $payload = json_decode(Identity::stringify(DB::table(app(DatabaseOptions::class)->table('outbox'))->where('type', $type->value)->sole()->payload), true, flags: JSON_THROW_ON_ERROR);
    if (!is_array($payload)) {
        throw new UnexpectedValueException('Expected an outbox envelope.');
    }
    $ids = ['document_id' => Identity::stringify(Hub::aggregate($node)->getKey()), 'command_id' => 'cmd', 'generation' => 0];
    $data = $ids + ($reject === null ? ['receipt_id' => $result['receipt_id'], 'position' => 0] : ['rejection_code' => $reject]);
    DB::table(app(DatabaseOptions::class)->table('collaboration_commands'))->where('id', $row['id'])->update([
        'registered_at' => '2000-01-01 00:00:00', 'replay_until' => '2000-01-02 00:00:00',
    ]);
    $other = new CommandActor($scope->principal, null, 'test', 'other', $scope->driveId, $scope->resourceId);
    expect($payload['data'])->toEqual($data)
        ->and(array_keys($data))->toEqualCanonicalizing($type->spec()->allowedKeys())
        ->and($payload['_traceparent'])->toBe($parent)
        ->and($reader->settlement($other, 'cmd'))->toBeNull()
        ->and($reader->settlement($scope, 'cmd'))->toEqual($ids + [
            'state' => $reject === null ? 'committed' : 'rejected',
            'receipt_id' => $result['receipt_id'], 'rejection_code' => $reject, 'to_seq' => $reject === null ? 0 : null,
        ]);
})->with([null, 'invalid_target']);

it('rejects non-UTF-8 command keys on register and omits invalid legacy keys from settlement events', function (): void {
    Hub::configure();
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $doc = app(CollaborativeState::class)->lock(Identity::stringify($node->getKey()));
        app(RoomOwnership::class)->selectProfile($doc, strict: true);
        app(RoomOwnership::class)->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, Identity::stringify($node->getKey()));
    $journal = app(CommandJournal::class);
    expect(fn () => $journal->register($scope, "\xff\xfe", (string) Str::uuid(), hash('sha256', 'p'), 0, 1, 0, []))
        ->toThrow(RoomWriteConflict::class);

    // PostgreSQL rejects invalid UTF-8 at the column level; SQLite and MySQL VARBINARY allow legacy rows.
    if (DB::getDriverName() === 'pgsql') {
        return;
    }

    $row = $journal->register($scope, 'legacy-utf8', (string) Str::uuid(), hash('sha256', 'p'), 0, 1, 0, []);
    DB::table(app(DatabaseOptions::class)->table('collaboration_commands'))->where('id', $row['id'])->update(['command_id' => "\xff\xfe"]);
    $result = $journal->settle(Identity::stringify($row['id']), $owner, 1, 0, 0, Identity::stringify($row['fingerprint']), [], [], 'invalid_target');
    expect($result['state'])->toBe('rejected');
    $payload = json_decode(Identity::stringify(DB::table(app(DatabaseOptions::class)->table('outbox'))->where('type', CommandEventType::Rejected->value)->latest('outbox_seq')->first()->payload), true, flags: JSON_THROW_ON_ERROR);
    expect($payload['data'])->not->toHaveKey('command_id');
});
