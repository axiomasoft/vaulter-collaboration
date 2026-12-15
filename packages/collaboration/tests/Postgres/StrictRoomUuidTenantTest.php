<?php

declare(strict_types=1);

use Illuminate\Foundation\Testing\DatabaseMigrations;
use Illuminate\Support\Str;
use Vaulter\Collaboration\Persistence\CommandActor;
use Vaulter\Collaboration\Persistence\CommandJournal;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Collaboration\Schema\CollaborationSchema;
use Vaulter\Collaboration\Tests\Collaboration\CollaborationEnabledTestCase;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Configuration\IdsOptions;
use Vaulter\Configuration\TenancyOptions;
use Vaulter\Contracts\Tenancy\TenantResolver;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Tenancy\Tenancy;
use Vaulter\Testing\Tenancy\MutableTenantResolver;
use Vaulter\ValueObjects\Access\Actor;

uses(CollaborationEnabledTestCase::class, DatabaseMigrations::class);

afterEach(fn () => MutableTenantResolver::clearFixtureStamps());

it('keeps strict room and journal tenant keys through schema creation and writes', function (string $mode, string $tenant): void {
    Hub::configure();
    config(['vaulter.tenancy.enabled' => true, 'vaulter.tenancy.resolver' => MutableTenantResolver::class]);
    app()->forgetInstance(TenancyOptions::class);
    app()->forgetInstance(Tenancy::class);
    $resolver = new MutableTenantResolver;
    $resolver->tenant = $tenant;
    app()->instance(TenantResolver::class, $resolver);
    $node = Hub::document();

    config(['vaulter.ids.host_keys' => $mode]);
    app()->forgetInstance(IdsOptions::class);
    $schema = app(CollaborationSchema::class);
    $tables = app(SchemaHelpers::class);
    foreach (['collaboration_client_ids', 'collaboration_commands'] as $entity) {
        $schema->drop($entity);
        $schema->create($entity);
        expect(collect($schema->keyColumns())->contains(fn ($key): bool => $key->table === $entity && $key->column === 'tenant_id' && $key->kind === 'HK'))->toBeTrue();
        $columns = $tables->schemaConnection()->getColumns($tables->table($entity));
        $column = collect($columns)->firstWhere('name', 'tenant_id');
        expect($column['nullable'])->toBeFalse();
        if ($tables->dbConnection()->getDriverName() === 'pgsql') {
            expect($column['type_name'])->toBe($mode === 'uuid' ? 'uuid' : 'varchar');
        }
    }

    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $db->transaction(function () use ($node, $tenant): void {
        $document = app(CollaborativeState::class)->lock($node->id);
        $rooms = app(RoomOwnership::class);
        expect($rooms->selectProfile($document, true)->profile)->toBe('strict');
        $owner = (string) Str::uuid();
        $rooms->acquire($document, $owner);
        $session = (string) Str::uuid();
        $client = $rooms->bindBrowser($document, $tenant, 'writer', $session);
        $rooms->assertBrowser($document, $tenant, 'writer', $session, $client);
        expect($rooms->allocateServer($document, $tenant, $owner, []))->toBeGreaterThan(0);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), $tenant, 'project', 'writer', (string) $node->drive_id, (string) $node->id);
    $result = app(CommandJournal::class)->register($scope, 'edit', (string) Str::uuid(), hash('sha256', 'edit'), 0, 1, 0, []);
    foreach (['collaboration_client_ids', 'collaboration_commands'] as $entity) {
        expect($tables->dbConnection()->table($tables->table($entity))->distinct()->pluck('tenant_id')->all())->toBe([$tenant]);
    }
    expect($result['state'])->toBe('running');
})->with([['uuid', '01950000-0000-7000-8000-000000000099'], ['string', 'team-west']]);
