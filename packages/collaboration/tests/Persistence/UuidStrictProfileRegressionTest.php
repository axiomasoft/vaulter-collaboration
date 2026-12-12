<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Str;
use Vaulter\Collaboration\Persistence\CommandActor;
use Vaulter\Collaboration\Persistence\CommandJournal;
use Vaulter\Collaboration\Persistence\LogTables;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\Persistence\UpdateEnvelope;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Configuration\IdsOptions;
use Vaulter\Configuration\TenancyOptions;
use Vaulter\Contracts\Tenancy\TenantResolver;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\Schema\HostKeyColumns;
use Vaulter\Tenancy\Tenancy;
use Vaulter\Testing\Tenancy\MutableTenantResolver;
use Vaulter\ValueObjects\Access\Actor;

afterEach(fn () => MutableTenantResolver::clearFixtureStamps());

it('preserves strict profile, client_ids, command journal, and office settlement with UUID tenant_id', function (): void {
    Hub::configure();
    $tenantUuid = '01950000-0000-7000-8000-000000000001';
    config()->set('vaulter.tenancy.enabled', true);
    config()->set('vaulter.tenancy.resolver', MutableTenantResolver::class);
    app()->forgetInstance(TenancyOptions::class);
    app()->forgetInstance(Tenancy::class);
    $tenantResolver = new MutableTenantResolver;
    $tenantResolver->tenant = $tenantUuid;
    app()->instance(TenantResolver::class, $tenantResolver);
    config()->set('vaulter-collaboration.strict_profile', true);

    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(static fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());

    $owner = (string) Str::uuid();
    $session = (string) Str::uuid();
    $docId = null;

    $head = $db->transaction(function () use ($node, $owner, $session, &$docId): mixed {
        $locked = app(CollaborativeState::class)->lock($node->getKey());
        $docId = $locked->documentId;
        expect($locked->tenantId)->toBe('01950000-0000-7000-8000-000000000001');

        $rooms = app(RoomOwnership::class);
        $head = $rooms->selectProfile($locked, strict: true);
        expect($head->profile)->toBe('strict');
        $rooms->acquire($locked, $owner);

        $clients = app(LogTables::class)->table('collaboration_client_ids');
        expect(fn () => $rooms->bindBrowser($locked, null, 'sub-uuid', $session))->toThrow(RoomWriteConflict::class)
            ->and(fn () => $rooms->allocateServer($locked, 0, $owner, [1002]))->toThrow(RoomWriteConflict::class)
            ->and($clients->count())->toBe(0);

        $browserClientId = $rooms->bindBrowser($locked, $locked->tenantId, 'sub-uuid', $session);
        $rooms->assertBrowser($locked, $locked->tenantId, 'sub-uuid', $session, $browserClientId);
        $serverClientId = $rooms->allocateServer($locked, $locked->tenantId, $owner, [1001]);
        expect($browserClientId)->toBeGreaterThanOrEqual(0x80000000)
            ->and($serverClientId)->toBe(1)
            ->and($rooms->allocateServer($locked, $locked->tenantId, $owner, []))->toBe($serverClientId);

        (clone $clients)->where('session_id', $owner)->update(['tenant_id' => null]);
        expect(fn () => $rooms->allocateServer($locked, $locked->tenantId, $owner, [1003]))->toThrow(RoomWriteConflict::class)
            ->and((clone $clients)->where('client_id', 1003)->exists())->toBeFalse();
        (clone $clients)->where('session_id', $owner)->update(['tenant_id' => $locked->tenantId]);

        return $head;
    });

    expect($head->profile)->toBe('strict')
        ->and(app(LogTables::class)->table('collaboration_client_ids')->where('session_id', $session)->value('tenant_id'))
        ->toBe($tenantUuid);

    $actor = Actor::user(AccessTestHelpers::user())->ref();
    $scope = new CommandActor($actor, $tenantUuid, 'editor', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $proposal = (string) Str::uuid();
    $digest = hash('sha256', 'uuid-proposal');
    $journal = app(CommandJournal::class);

    $registered = $journal->register($scope, 'uuid-cmd-1', $proposal, $digest, 0, 1, 0, ['atomic_effects' => []]);
    expect($registered['state'])->toBe('running')
        ->and(app(LogTables::class)->table('collaboration_commands')->where('id', $registered['id'])->value('tenant_id'))
        ->toBe($tenantUuid);

    $route = [$tenantUuid, 'editor', 'writer', (string) $node->getKey(), (string) $docId, 0, 'uuid-cmd-1', $proposal, $digest];
    expect($journal->officeCommand(...$route))->toBe(['state' => 'running'])
        ->and($journal->officeSettlement(...$route))->toBeNull()
        ->and($journal->officeCommand(...array_replace($route, [0 => (string) Str::uuid()])))->toBeNull()
        ->and($journal->officeCommand(...array_replace($route, [8 => hash('sha256', 'other')])))->toBeNull();

    $stateVersion = Hub::aggregate($node)->state_version;
    $envelope = new UpdateEnvelope(0, (string) Str::uuid(), 'uuid-update', hash('sha256', 'uuid-update'), 'server', seedStateVersion: $stateVersion);
    $settled = $journal->settle($registered['id'], $owner, 1, 0, 0, $registered['fingerprint'], [$envelope], ['ok' => true]);
    expect($settled['state'])->toBe('committed');

    $settlement = $journal->officeSettlement($tenantUuid, 'editor', 'writer', (string) $node->getKey(), (string) $docId, 0, 'uuid-cmd-1', $proposal, $digest);
    expect($settlement)->not->toBeNull()
        ->and($settlement['state'])->toBe('committed')
        ->and($settlement['receipt_id'])->toBe($settled['receipt_id']);
});

it('defines uuid tenant_id columns in StrictRoomSchema when host_keys = uuid', function (): void {
    config()->set('vaulter.ids.host_keys', 'uuid');
    app()->forgetInstance(IdsOptions::class);

    Schema::dropIfExists('tmp_collab_uuid_probe');
    Schema::create('tmp_collab_uuid_probe', static function (Blueprint $table): void {
        $table->bigInteger('document_id');
        $table->bigInteger('generation');
        HostKeyColumns::add($table, 'tenant_id', nullable: true, index: false);
    });

    $uuid = '01950000-0000-7000-8000-000000000002';
    DB::table('tmp_collab_uuid_probe')->insert(['document_id' => 1, 'generation' => 0, 'tenant_id' => $uuid]);
    expect(DB::table('tmp_collab_uuid_probe')->value('tenant_id'))->toBe($uuid);

    Schema::dropIfExists('tmp_collab_uuid_probe');
});
