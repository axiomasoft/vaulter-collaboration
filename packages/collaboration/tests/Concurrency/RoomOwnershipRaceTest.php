<?php

declare(strict_types=1);

use Illuminate\Support\Str;
use Vaulter\Collaboration\Persistence\CommandActor;
use Vaulter\Collaboration\Persistence\CommandJournal;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\Persistence\UpdateEnvelope;
use Vaulter\Collaboration\Persistence\UpdateLog;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Concurrency\RaceFixtures;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\Testing\Concurrency\ForkRace;
use Vaulter\ValueObjects\Access\Actor;

it('gives concurrent room owners one lease and fences the winner after handoff', function (): void {
    $db = app(VaulterDatabase::class);
    ForkRace::skipUnlessSupported($this, $db->connection()->getName());
    Hub::configure();
    $node = RaceFixtures::document();
    $nodeId = $node->getKey();
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $db->transaction(fn () => app(RoomOwnership::class)->selectProfile(app(CollaborativeState::class)->lock($nodeId), strict: true));
    $owners = [(string) Str::uuid(), (string) Str::uuid()];
    $attempt = static fn (string $owner): Closure => static fn (): array => RaceFixtures::attempt(static function () use ($nodeId, $owner): void {
        app(VaulterDatabase::class)->transaction(
            static fn () => app(RoomOwnership::class)->acquire(app(CollaborativeState::class)->lock($nodeId), $owner),
        );
    });
    $results = RaceFixtures::race(array_map($attempt, $owners));
    $outcomes = array_column($results, 'kind');
    expect($outcomes)->toEqualCanonicalizing(['committed', 'collaboration_room_conflict']);
    $winner = $owners[array_search('committed', $outcomes, strict: true)];
    $loser = $owners[array_search('collaboration_room_conflict', $outcomes, strict: true)];

    $aggregate = Hub::aggregate($node);
    $seed = new UpdateEnvelope($aggregate->collab_epoch, (string) Str::uuid(), 'once', hash('sha256', 'once'), 'server', $aggregate->state_version);
    $append = static fn (string $owner, int $fence) => app(UpdateLog::class)->appendFenced(
        $nodeId, $seed, $owner, $fence, 0, static fn (): null => null,
    );
    $late = static fn () => $append($winner, 1);
    $db->transaction(function () use ($nodeId, $winner, $loser): void {
        $locked = app(CollaborativeState::class)->lock($nodeId);
        $rooms = app(RoomOwnership::class);
        $rooms->release($locked, $winner, 1);
        expect($rooms->acquire($locked, $loser)->ownerFence)->toBe(2)
            ->and(fn () => $rooms->renew($locked, $winner, 1))->toThrow(RoomWriteConflict::class, 'stale_owner');
    });

    expect($late)->toThrow(RoomWriteConflict::class, 'stale_owner')
        ->and($append($loser, 2)->seq)->toBe(1)
        ->and($late)->toThrow(RoomWriteConflict::class, 'stale_owner')
        ->and($append($loser, 2)->duplicate)->toBeTrue()
        ->and(app(UpdateLog::class)->snapshot($nodeId, $aggregate->collab_epoch)->tail)->toHaveCount(1);
});

it('settles the same selected command on two PostgreSQL workers with one committed position', function (): void {
    $db = app(VaulterDatabase::class);
    ForkRace::skipUnlessSupported($this, $db->connection()->getName());
    Hub::configure();
    $node = Hub::document();
    $id = (string) $node->getKey();
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $id, $owner): void {
        Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save();
        $doc = app(CollaborativeState::class)->lock($id);
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($doc, strict: true);
        $rooms->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, $id);
    $journal = app(CommandJournal::class);
    $selected = $journal->register($scope, 'race', (string) Str::uuid(), hash('sha256', 'intent'), 0, 1, 0, ['atomic_effects' => []]);
    $seed = new UpdateEnvelope(0, (string) Str::uuid(), 'once', hash('sha256', 'once'), 'server', Hub::aggregate($node)->state_version);
    $work = static fn (): array => RaceFixtures::attempt(static function () use ($selected, $owner, $seed): void {
        $result = app(CommandJournal::class)->settle(
            $selected['id'], $owner, 1, 0, 0, $selected['fingerprint'], [$seed], ['blocks' => []],
        );
        if ($result['state'] !== 'committed' || $result['to_seq'] !== 1) {
            throw new LogicException('Expected the original command receipt.');
        }
    });
    $workers = RaceFixtures::race([$work, $work]);
    expect(array_column($workers, 'kind'))->toBe(['committed', 'committed'])
        ->and($journal->status($scope, 'race'))->toMatchArray(['state' => 'committed', 'from_seq' => 1, 'to_seq' => 1])
        ->and(app(UpdateLog::class)->snapshot($id, 0)->tail)->toHaveCount(1);
});
