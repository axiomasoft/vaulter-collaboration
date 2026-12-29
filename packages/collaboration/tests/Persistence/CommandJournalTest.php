<?php

declare(strict_types=1);

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Vaulter\Collaboration\Contracts\CommandPayloadNormalizer;
use Vaulter\Collaboration\Exceptions\CollaborationEpochMismatchException;
use Vaulter\Collaboration\Persistence\CommandActor;
use Vaulter\Collaboration\Persistence\CommandCandidates;
use Vaulter\Collaboration\Persistence\CommandJournal;
use Vaulter\Collaboration\Persistence\LogTables;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\Persistence\UpdateEnvelope;
use Vaulter\Collaboration\Persistence\UpdateLog;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Revocation;
use Vaulter\Configuration\DatabaseOptions;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Data\Access\GrantInput;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\ValueObjects\Access\Actor;

it('retains a running intent on stale base and atomically commits bytes and one receipt on retry', function (): void {
    Hub::configure();
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $locked = app(CollaborativeState::class)->lock($node->getKey());
        app(RoomOwnership::class)->selectProfile($locked, strict: true);
        app(RoomOwnership::class)->acquire($locked, $owner);
    });
    $aggregate = Hub::aggregate($node);
    $update = static fn (string $payload, ?int $seed = null): UpdateEnvelope => new UpdateEnvelope($aggregate->collab_epoch, (string) Str::uuid(), $payload, hash('sha256', $payload), 'server', $seed);
    $log = app(UpdateLog::class);
    $log->appendFenced($node->getKey(), $update('seed', $aggregate->state_version), $owner, 1, 0, static fn (): null => null);
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $proposal = (string) Str::uuid();
    $digest = hash('sha256', 'proposal');
    $register = fn () => $journal->register($scope, 'cmd-1', $proposal, $digest, 0, 1, 1, ['atomic_effects' => []]);
    $running = $register();
    $commands = app(LogTables::class)->table('collaboration_commands')->where('id', $running['id']);
    $expiry = (clone $commands)->value('replay_until');
    // Both workers can read the same command before the first settlement wins the document lock.
    $next = fn () => $db->transaction(fn () => $journal->next(app(CollaborativeState::class)->lock($node->getKey())));
    expect($next()['id'])->toBe($running['id'])->and($next()['id'])->toBe($running['id'])
        ->and($register())->toBe($running);
    $log->appendFenced($node->getKey(), $update('human'), $owner, 1, 1, static fn (): null => null);

    $prepared = $update('agent');
    $settle = fn (int $base, int $fence) => $journal->settle($running['id'], $owner, $fence, 0, $base, $running['fingerprint'], [$prepared], ['blocks' => []]);
    $tables = app(DatabaseOptions::class);
    $outbox = DB::table($tables->table('outbox'))->count();
    expect(fn () => $settle(1, 1))->toThrow(RoomWriteConflict::class, 'base_moved')
        ->and($journal->status($scope, 'cmd-1')['state'])->toBe('running');
    $request = [
        'kind' => 'commit', 'id' => $running['id'], 'fingerprint' => $running['fingerprint'],
        'generation' => 0, 'owner_id' => $owner, 'owner_fence' => 1, 'base_seq' => 2,
        'updates' => [['update_id' => $prepared->updateId, 'payload' => base64_encode($prepared->payload), 'sha256' => $prepared->sha256()]],
    ];
    Hub::call('commands/settle', $request + ['evidence' => ['invalid']], null)->assertUnprocessable();
    $evidence = ['ranges' => [['window' => ' exact text ']]];
    $accepted = Hub::call('commands/settle', $request + ['evidence' => $evidence], null)->assertOk()->json();
    expect($accepted)->toMatchArray(['state' => 'committed', 'base_seq' => 2, 'from_seq' => 3, 'to_seq' => 3])
        ->and($settle(2, 9))->toBe($accepted)
        ->and($register())->toBe($accepted)
        ->and((clone $commands)->value('replay_until'))->toBe($expiry)
        ->and($journal->evidence($scope, $accepted['receipt_id'])['evidence'])->toBe($evidence)
        ->and($log->snapshot($node->getKey(), 0)->tail[2]['sha256'])->toBe($prepared->sha256())
        ->and(DB::table($tables->table('outbox'))->count())->toBe($outbox + 1);
});

it('replays the exact committed command only for its generation and before the exclusive deadline', function (): void {
    Hub::configure();
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save();
        $doc = app(CollaborativeState::class)->lock($node->getKey());
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($doc, strict: true);
        $rooms->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $tables = app(LogTables::class);
    $proposal = (string) Str::uuid();
    $register = fn () => $journal->register($scope, 'lost', $proposal, hash('sha256', 'intent'), 0, 1, 0, ['atomic_effects' => []]);
    $running = $register();
    $update = new UpdateEnvelope(0, (string) Str::uuid(), 'paragraph', hash('sha256', 'paragraph'), 'server', Hub::aggregate($node)->state_version);
    $settle = fn (int $generation = 0) => $journal->settle($running['id'], $owner, 1, $generation, 0, $running['fingerprint'], [$update], ['blocks' => []]);
    $accepted = $settle();
    expect($accepted)->toMatchArray(['state' => 'committed', 'generation' => 0, 'to_seq' => 1])
        ->and($accepted['receipt_id'])->toBeString()
        ->and(fn () => $settle(1))->toThrow(CollaborationEpochMismatchException::class);

    $commands = $tables->table('collaboration_commands')->where('id', $running['id']);
    $deadline = LogTables::time($commands->value('replay_until'), 'UTC');
    $registered = LogTables::time($commands->value('registered_at'), 'UTC');
    expect($deadline->equalTo($registered->copy()->addDay()))->toBeTrue();
    $this->travelTo($deadline->copy()->subMicrosecond());
    expect($register())->toBe($accepted)
        ->and($settle())->toBe($accepted);

    // PostgreSQL uses clock_timestamp() even when PHP time is frozen. Move the row's deadline
    // to the current database instant. SQLite and MySQL check equality and +1 microsecond exactly.
    if ($db->driver() === 'pgsql') {
        $commands->update(['replay_until' => $tables->timestamp($tables->leaseClock())]);
    }
    foreach ([$deadline, $deadline->copy()->addMicrosecond()] as $at) {
        $this->travelTo($at);
        expect($register)->toThrow(RoomWriteConflict::class, 'key_expired')
            ->and($settle)->toThrow(RoomWriteConflict::class, 'key_expired')
            ->and($journal->status($scope, 'lost'))->toBe($accepted);
    }
    // A later restore fences both the original delivery and one relabelled with the new generation.
    $db->write(fn () => Hub::aggregate($node)->forceFill(['collab_epoch' => 1])->save());
    expect(fn () => $settle(0))->toThrow(CollaborationEpochMismatchException::class)
        ->and(fn () => $settle(1))->toThrow(RoomWriteConflict::class, 'generation_changed')
        ->and($journal->status($scope, 'lost'))->toBe($accepted);
    expect($tables->table('collaboration_commands')->count())->toBe(1)
        ->and($tables->table('collaboration_receipts')->count())->toBe(1)
        ->and($tables->table('collaboration_updates')->pluck('update_id')->all())->toBe([$update->updateId]);
});

it('terminally rejects an intent after Edit is revoked and refuses replay after View is revoked', function (): void {
    Hub::configure();
    ['drive' => $drive, 'folder' => $folder, 'grant' => $grant, 'node' => $node] = Revocation::inheritedDocument();
    $reader = $drive->access()->grant($node->getKey(), new GrantInput(subject: Revocation::subject(), role: RoleRegistry::READER));
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $doc = app(CollaborativeState::class)->lock($node->getKey());
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($doc, strict: true);
        $rooms->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $registered = $journal->register($scope, 'cmd-1', (string) Str::uuid(), hash('sha256', 'proposal'), 0, 1, 0, ['atomic_effects' => []]);
    $drive->access()->revoke($folder->id, $grant->id);

    $result = $journal->settle($registered['id'], $owner, 1, 0, 0, $registered['fingerprint'], [], []);
    expect($result)->toMatchArray(['state' => 'rejected', 'rejection_code' => 'edit_revoked', 'receipt_id' => null])
        ->and($journal->status($scope, 'cmd-1'))->toBe($result)
        ->and(app(UpdateLog::class)->snapshot($node->getKey(), 0)->headSeq)->toBe(0);

    $drive->access()->revoke($node->getKey(), $reader->id);
    expect(fn () => $journal->status($scope, 'cmd-1'))->toThrow(NodeNotFoundException::class);
});

it('reports a committed command after the replay window and still expires an open one', function (): void {
    Hub::configure();
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $doc = app(CollaborativeState::class)->lock($node->getKey());
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($doc, strict: true);
        $rooms->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $proposal = (string) Str::uuid();
    $committed = $journal->register($scope, 'cmd-committed', $proposal, hash('sha256', 'committed'), 0, 1, 0, ['atomic_effects' => []]);
    $open = $journal->register($scope, 'cmd-open', (string) Str::uuid(), hash('sha256', 'open'), 0, 1, 0, ['atomic_effects' => []]);
    $receipt = (string) Str::uuid();
    $commands = fn () => DB::table(app(DatabaseOptions::class)->table('collaboration_commands'));
    $commands()->where('id', $committed['id'])->update([
        'state' => 'committed', 'receipt_id' => $receipt, 'owner_fence' => 1,
        'base_seq' => 4, 'to_seq' => 4, 'from_seq' => null,
        'evidence' => json_encode(['ranges' => []], JSON_THROW_ON_ERROR),
        'finalized_at' => '2000-01-02 00:00:00', 'evidence_expires_at' => '2000-01-03 00:00:00',
        'registered_at' => '2000-01-01 00:00:00', 'replay_until' => '2000-01-02 00:00:00',
    ]);
    $commands()->where('id', $open['id'])->update([
        'registered_at' => '2000-01-01 00:00:00', 'replay_until' => '2000-01-02 00:00:00',
    ]);

    $status = $journal->status($scope, 'cmd-committed');
    expect($status['state'])->toBe('committed')
        ->and($status['receipt_id'])->toBe($receipt)
        ->and($status['generation'])->toBe(0)
        ->and($status['to_seq'])->toBe(4);
    expect(fn () => $journal->register($scope, 'cmd-committed', $proposal, hash('sha256', 'committed'), 0, 1, 0, ['atomic_effects' => []]))
        ->toThrow(RoomWriteConflict::class, 'key_expired');
    expect(fn () => $journal->settle($committed['id'], $owner, 1, 0, 0, $committed['fingerprint'], [], []))
        ->toThrow(RoomWriteConflict::class, 'key_expired');
    expect(fn () => $journal->status($scope, 'cmd-open'))->toThrow(RoomWriteConflict::class, 'key_expired');
});

it('leaves a command running when its stored authority is malformed', function (): void {
    Hub::configure();
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $doc = app(CollaborativeState::class)->lock($node->getKey());
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($doc, strict: true);
        $rooms->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $command = $journal->register($scope, 'cmd-1', (string) Str::uuid(), hash('sha256', 'proposal'), 0, 1, 0, ['atomic_effects' => []]);
    $commands = DB::table(app(DatabaseOptions::class)->table('collaboration_commands'));
    $commands->where('id', $command['id'])->update(['intent' => json_encode([
        'principal_type' => ['invalid'], 'principal_id' => $scope->principal->id,
        'tenant' => $scope->tenant, 'drive_id' => $scope->driveId, 'operation' => ['atomic_effects' => []],
    ], JSON_THROW_ON_ERROR)]);

    expect(fn () => $journal->settle($command['id'], $owner, 1, 0, 0, $command['fingerprint'], [], []))
        ->toThrow(LogicException::class, 'Invalid stored collaboration command scope.')
        ->and($journal->status($scope, 'cmd-1'))->toBe($command);
});

it('rejects a full discovery batch of trashed documents and finds the next healthy target', function (): void {
    Hub::configure();
    $db = app(VaulterDatabase::class);
    $journal = app(CommandJournal::class);
    $actor = Actor::user(AccessTestHelpers::user())->ref();
    $proposal = (string) Str::uuid();
    $digest = hash('sha256', 'proposal');
    $trashedCommands = [];

    $this->freezeTime();
    for ($index = 0; $index <= 16; $index++) {
        $node = Hub::document();
        $aggregate = Hub::aggregate($node);
        $db->write(fn () => $aggregate->forceFill(['write_mode' => 'journal'])->save());
        $db->transaction(function () use ($node): void {
            $doc = app(CollaborativeState::class)->lock($node->getKey());
            app(RoomOwnership::class)->selectProfile($doc, strict: true);
        });
        $scope = new CommandActor($actor, null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
        $command = $journal->register($scope, 'cmd-1', $proposal, $digest, 0, 1, 0, ['atomic_effects' => []]);
        if ($index < 16) {
            $trashedDrive = Vaulter::drive($node->storage()->firstOrFail())->asSystem('journal test');
            $trashedDrive->nodes()->trash($node->id);
            $trashedNode = $node->id;
            $trashedCommand = $command;
            $trashedCommands[] = $command['id'];
        }
        $this->travel(1)->seconds();
    }

    $target = ['document' => (string) $aggregate->getKey(), 'generation' => 0];
    expect($journal->targets())->toBe([$target])
        ->and($journal->targets())->toBe([$target]);

    $commands = DB::table(app(DatabaseOptions::class)->table('collaboration_commands'));
    expect($commands->whereIn('id', $trashedCommands)->whereNotNull('document_id')->whereNotNull('finalized_at')
        ->where('state', 'rejected')->where('rejection_code', 'resource_unavailable')->count())->toBe(16);

    $trashedDrive->trash()->restore($trashedNode);
    $replay = $journal->settle($trashedCommand['id'], (string) Str::uuid(), 1, 0, 0, $trashedCommand['fingerprint'], [], []);
    expect($replay)->toMatchArray(['state' => 'rejected', 'rejection_code' => 'resource_unavailable', 'receipt_id' => null])
        ->and($journal->targets())->toBe([$target]);
});

it('discovers the current generation behind a full batch of abandoned generations', function (): void {
    Hub::configure();
    $node = Hub::document();
    $document = Hub::aggregate($node);
    $db = app(VaulterDatabase::class);
    $journal = app(CommandJournal::class);
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());

    for ($generation = 0; $generation <= 16; $generation++) {
        // A generation can change while collaboration's document event sink is offline.
        $db->transaction(function () use ($node, $document, $generation): void {
            $document->forceFill(['write_mode' => 'journal', 'collab_epoch' => $generation])->save();
            app(RoomOwnership::class)->selectProfile(app(CollaborativeState::class)->lock($node->getKey()), strict: true);
        });
        $journal->register($scope, 'cmd-'.$generation, (string) Str::uuid(), hash('sha256', 'intent'), $generation, 1, 0, ['atomic_effects' => []]);
    }

    $reader = app(CommandCandidates::class);
    $commands = app(LogTables::class)->table('collaboration_commands');
    $baseline = (clone $commands)->where('state', 'running')
        ->selectRaw('document_id, generation, min(registered_at) as first_registered')
        ->groupBy('document_id', 'generation')->orderBy('first_registered')->orderBy('document_id')->orderBy('generation')
        ->limit(16)->get()->map(static fn (object $row): array => [
            'document' => (string) $row->document_id, 'generation' => (int) $row->generation,
        ])->all();
    $expiry = (clone $commands)->orderBy('id')->pluck('replay_until')->all();
    expect($reader->page([], 16))->toEqual($baseline)
        ->and($reader->page($baseline, 16))->toHaveCount(1)
        ->and((clone $commands)->where('state', 'running')->count())->toBe(17);
    $target = ['document' => (string) $document->getKey(), 'generation' => 16];
    expect($journal->targets())->toBe([$target])
        ->and($journal->targets())->toBe([$target])
        ->and($journal->status($scope, 'cmd-16'))->toMatchArray(['state' => 'running'])
        ->and((clone $commands)->orderBy('id')->pluck('replay_until')->all())->toBe($expiry);
    for ($generation = 0; $generation < 16; $generation++) {
        expect($journal->status($scope, 'cmd-'.$generation))->toMatchArray(['state' => 'rejected', 'rejection_code' => 'generation_changed']);
    }

    // A prepared command overtaken by a restore still gets its recorded refusal.
    $rejected = $journal->status($scope, 'cmd-0');
    $late = fn (int $generation) => $journal->settle($rejected['id'], (string) Str::uuid(), 1, $generation, 0, $rejected['fingerprint'], [], []);
    expect($late(0))->toBe($rejected)
        ->and(fn () => $late(16))->toThrow(RoomWriteConflict::class, 'generation_changed');
});

it('captures per-command traceparent independently and preserves idempotent fingerprint', function (): void {
    Hub::configure();
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $lockedDoc = null;
    $db->transaction(function () use ($node, $owner, &$lockedDoc): void {
        $locked = app(CollaborativeState::class)->lock($node->getKey());
        app(RoomOwnership::class)->selectProfile($locked, strict: true);
        app(RoomOwnership::class)->acquire($locked, $owner);
        $lockedDoc = $locked;
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $tracedParent = '00-0123456789abcdef0123456789abcdef-89abcdef01234567-01';
    $proposal1 = (string) Str::uuid();
    $digest1 = hash('sha256', 'cmd-traced');
    $proposal2 = (string) Str::uuid();
    $digest2 = hash('sha256', 'cmd-untraced');

    $first = $journal->register($scope, 'cmd-traced', $proposal1, $digest1, 0, 1, 0, ['atomic_effects' => []], $tracedParent);
    expect($first['traceparent'])->toBe($tracedParent)
        ->and($journal->register($scope, 'cmd-traced', $proposal1, $digest1, 0, 1, 0, ['atomic_effects' => []]))->toBe($first);

    $second = $journal->register($scope, 'cmd-untraced', $proposal2, $digest2, 0, 1, 0, ['atomic_effects' => []]);
    expect($second['traceparent'])->toBeNull();

    $nextFirst = $db->transaction(fn () => $journal->next(app(CollaborativeState::class)->lock($node->getKey())));
    expect($nextFirst)->toMatchArray(['id' => $first['id'], 'traceparent' => $tracedParent]);

    $journal->settle($first['id'], $owner, 1, 0, 0, $first['fingerprint'], [], ['ranges' => []]);
    $nextSecond = $db->transaction(fn () => $journal->next(app(CollaborativeState::class)->lock($node->getKey())));
    expect($nextSecond)->toMatchArray(['id' => $second['id'], 'traceparent' => null]);
});

it('refuses tenant drift before exposing or settling a command', function (bool $row, bool $intent): void {
    Hub::configure();
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $doc = app(CollaborativeState::class)->lock($node->getKey());
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($doc, strict: true);
        $rooms->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $command = $journal->register($scope, 'cmd-1', (string) Str::uuid(), hash('sha256', 'proposal'), 0, 1, 0, ['atomic_effects' => []]);
    $commands = DB::table(app(DatabaseOptions::class)->table('collaboration_commands'));
    $commands->where('id', $command['id']);
    $stored = json_decode((clone $commands)->value('intent'), true, flags: JSON_THROW_ON_ERROR);
    $stored['tenant'] = $intent ? '0' : null;
    $commands->update(['tenant_id' => $row ? '0' : null, 'intent' => json_encode($stored, JSON_THROW_ON_ERROR)]);

    expect(fn () => $db->transaction(fn () => $journal->next(app(CollaborativeState::class)->lock($node->getKey()))))
        ->toThrow(LogicException::class, 'Invalid stored collaboration command scope.')
        ->and(fn () => $journal->settle($command['id'], $owner, 1, 0, 0, $command['fingerprint'], [], []))
        ->toThrow(LogicException::class, 'Invalid stored collaboration command scope.')
        ->and($commands->value('state'))->toBe('running');
})->with([[true, false], [false, true], [true, true]]);

it('normalizes legacy Office mark strings via the default OfficeCommandPayloadNormalizer', function (): void {
    Hub::configure();
    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $doc = app(CollaborativeState::class)->lock($node->getKey());
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($doc, strict: true);
        $rooms->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    $journal = app(CommandJournal::class);
    $intent = [
        'preconditions' => [[
            'expected_block' => [
                'content' => [
                    ['type' => 'text', 'text' => 'Bold', 'marks' => "{\"type\":\"bold\"}\n{\"type\":\"italic\"}"],
                    ['type' => 'text', 'text' => 'Plain', 'marks' => ''],
                ],
            ],
        ]],
        'atomic_effects' => [],
    ];
    $journal->register($scope, 'cmd-marks', (string) Str::uuid(), hash('sha256', 'marks'), 0, 1, 0, $intent);

    $documentId = (string) Hub::aggregate($node)->getKey();
    $defaultNext = Hub::callV2('commands/next', [
        'document_id' => $documentId,
        'generation' => 0,
        'owner_id' => $owner,
        'owner_fence' => 1,
    ], null)->assertOk()->json('command');

    expect($defaultNext['intent']['preconditions'][0]['expected_block']['content'][0]['marks'])
        ->toBe([['type' => 'bold'], ['type' => 'italic']])
        ->and($defaultNext['intent']['preconditions'][0]['expected_block']['content'][1]['marks'])
        ->toBe([]);
});

it('supports custom CommandPayloadNormalizer overrides via the container', function (): void {
    Hub::configure();
    app()->bind(CommandPayloadNormalizer::class, static fn (): CommandPayloadNormalizer => new class implements CommandPayloadNormalizer
    {
        public function normalize(array $command): array
        {
            $command['normalized_by'] = 'custom-module';

            return $command;
        }
    });

    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(function () use ($node, $owner): void {
        $doc = app(CollaborativeState::class)->lock($node->getKey());
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($doc, strict: true);
        $rooms->acquire($doc, $owner);
    });
    $scope = new CommandActor(Actor::user(AccessTestHelpers::user())->ref(), null, 'test', 'writer', (string) $node->drive_id, (string) $node->getKey());
    app(CommandJournal::class)->register($scope, 'cmd-custom', (string) Str::uuid(), hash('sha256', 'custom'), 0, 1, 0, ['atomic_effects' => []]);

    Hub::callV2('commands/next', [
        'document_id' => (string) Hub::aggregate($node)->getKey(),
        'generation' => 0,
        'owner_id' => $owner,
        'owner_fence' => 1,
    ], null)->assertOk()->assertJsonPath('command.normalized_by', 'custom-module');
});
