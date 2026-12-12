<?php

declare(strict_types=1);

use Illuminate\Support\Str;
use Vaulter\Collaboration\HocuspocusCollaborationDriver;
use Vaulter\Collaboration\Persistence\CommandActor;
use Vaulter\Collaboration\Persistence\CommandJournal;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Compaction;
use Vaulter\Collaboration\Tests\Support\DocumentsV1 as Docs;
use Vaulter\Documents\Data\Collaboration\CollaborationMode;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\ValueObjects\Access\Actor;

$matrix = json_decode(file_get_contents(__DIR__.'/../Fixtures/office-protocol.json'), true, flags: JSON_THROW_ON_ERROR);

it('negotiates the Office profile and checks live command availability on the selected generation', function (array $row) use ($matrix): void {
    Hub::configure();
    config()->set('vaulter-collaboration.strict_profile', $row['phpStrict']);
    config()->set('vaulter-collaboration.mode', $row['mode']);
    $node = Hub::document();
    $writer = AccessTestHelpers::user(1);
    $this->actingAs($writer);
    $scope = new CommandActor(Actor::user($writer)->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $initial = Hub::aggregate($node);
    expect($journal->projected($scope, $initial->collab_epoch, $initial->state_version))->toBeNull();

    $session = $this->postJson(Docs::url('documents/'.$node->getKey().'/collaboration/session'))
        ->assertCreated()->assertJsonPath('data.mode', 'write')->json('data');
    expect($session)->toMatchArray($matrix['session'])
        ->and($session['options']['writer_binding'] ?? false)->toBe($row['phpStrict']);

    $generation = $session['generation'];
    $room = $session['options']['room'];
    $token = $session['token'];
    $before = Hub::aggregate($node);
    $refusal = $matrix['refusals'][0]['http'];
    Hub::callV2('authenticate', ['room' => $room], $token, protocol: '1')
        ->assertConflict()->assertJsonPath('code', $refusal['code']);
    $auth = Hub::call('authenticate', ['room' => $room, 'strict_capable' => $row['hubStrict']], $token)
        ->assertOk()->assertJsonPath('mode', 'rw')->assertJsonPath('epoch', $generation);
    expect($auth->json('profile') ?? 'standard')->toBe($row['profile']);

    $register = fn () => $journal->register($scope, 'matrix', (string) Str::uuid(), hash('sha256', 'matrix'),
        $generation, $session['schema_version'], 0, ['atomic_effects' => []]);
    $marker = $journal->projected($scope, $generation, $before->state_version);
    if ($row['commands']) {
        $refusal = $matrix['refusals'][1]['http'];
        Hub::call('authenticate', ['room' => $room], $token)->assertConflict()
            ->assertJsonPath('code', $refusal['code'])->assertJsonPath('meta.context.reason', $refusal['meta']['context']['reason']);
        expect($marker)->toBe(['generation' => $generation, 'position' => 0])
            ->and($register()['state'])->toBe('running');
    } else {
        expect($marker)->toBeNull()
            ->and($register)->toThrow(RoomWriteConflict::class, 'strict_profile_required')
            ->and($journal->status($scope, 'matrix'))->toBeNull();
    }
    $after = Hub::aggregate($node);
    expect($after->state_version)->toBe($before->state_version)
        ->and($after->current_revision_id)->toBe($before->current_revision_id)
        ->and($after->collab_epoch)->toBe($generation)
        ->and(Compaction::seqs($node))->toBe([]);
})->with(array_map(static fn (array $row): array => [$row], array_column($matrix['profiles'], null, 'name')));

it('leaves workbook sessions to the Sheets transport', function (): void {
    $driver = app(HocuspocusCollaborationDriver::class);
    foreach (CollaborationMode::cases() as $mode) {
        expect($driver->supportsState('vaulter/spreadsheet', 'yjs-update-v1', 2, true, $mode))->toBeFalse();
    }
});
