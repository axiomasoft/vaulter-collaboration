<?php

declare(strict_types=1);

use Illuminate\Support\Sleep;
use Vaulter\Collaboration\Diagnostics\CheckpointMonitor;
use Vaulter\Collaboration\Diagnostics\CollaborationDiagnostics;
use Vaulter\Collaboration\Drain\DrainWaiter;
use Vaulter\Collaboration\Revocation\ControlTransport;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Compaction;
use Vaulter\Collaboration\Tests\Support\FakeHub;
use Vaulter\Collaboration\Tests\Support\RecordingControlTransport;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\ValueObjects\Access\Actor;

beforeEach(function (): void {
    Hub::configure();
    Sleep::fake(syncWithCarbon: true);
    $this->node = Hub::document(level: RoleRegistry::WRITER, actorId: 1);
});

it('reports room diagnostics and backlog summary while hiding invisible nodes', function (): void {
    Compaction::append($this->node, 'u1', seed: true);
    Compaction::append($this->node, 'u2');

    $diagnostics = app(CollaborationDiagnostics::class);
    $writer = Actor::user(AccessTestHelpers::user(1));
    $stranger = Actor::user(AccessTestHelpers::user(2));

    $room = $diagnostics->forDocument($writer, $this->node->getKey());
    expect($room)->not->toBeNull()
        ->and($room?->nodeId)->toBe((string) $this->node->getKey())
        ->and($room?->headSeq)->toBe(2)
        ->and($room?->checkpointSeq)->toBe(0)
        ->and($room?->pendingUpdates)->toBe(2)
        ->and($room?->pending)->toBeTrue()
        ->and($room?->markedThroughSequence)->toBe(2)
        ->and($room?->tailBytes)->toBeGreaterThan(0);

    expect($diagnostics->forDocument($stranger, $this->node->getKey()))->toBeNull();

    $summary = $diagnostics->pendingSummary();
    expect($summary->totalPendingDocuments)->toBe(1)
        ->and($summary->totalTailBytes)->toBe($room?->tailBytes ?? -1)
        ->and($summary->items)->toHaveCount(1)
        ->and($summary->items[0]['pending_updates'])->toBe(2);
});

it('flushes a pending document with wakeup control signal and enforces Edit ability', function (): void {
    FakeHub::install();
    $control = new RecordingControlTransport;
    app()->instance(ControlTransport::class, $control);

    Compaction::append($this->node, 'u1', seed: true);
    $diagnostics = app(CollaborationDiagnostics::class);

    $reader = AccessTestHelpers::user(2);
    AccessTestHelpers::grant($this->node, RoleRegistry::READER, subjectId: 2);
    expect(fn () => $diagnostics->flushDocument(Actor::user($reader), $this->node->getKey(), 5))
        ->toThrow(PermissionDeniedException::class);

    $stranger = AccessTestHelpers::user(3);
    expect(fn () => $diagnostics->flushDocument(Actor::user($stranger), $this->node->getKey(), 5))
        ->toThrow(NodeNotFoundException::class);

    $result = $diagnostics->flushDocument(Actor::user(AccessTestHelpers::user(1)), $this->node->getKey(), 10);

    expect($result->settled)->toBeTrue()
        ->and($result->drainRequested)->toBeTrue()
        ->and($result->wakeupDispatched)->toBeTrue()
        ->and($result->reason)->toBe('settled')
        ->and(Compaction::marker($this->node))->toBe([null, null])
        ->and($control->messages)->toContainEqual([
            'v' => 1,
            'type' => 'compaction_wakeup',
            'document_id' => (string) $this->node->getKey(),
        ]);

    $already = $diagnostics->flushDocument(Actor::system('cli'), $this->node->getKey(), 5);
    expect($already->settled)->toBeTrue()
        ->and($already->reason)->toBe('already_settled');
});

it('exposes vaulter:collaboration:status and vaulter:collaboration:checkpoint artisan commands', function (): void {
    FakeHub::install();
    Compaction::append($this->node, 'cmd-u1', seed: true);

    $this->artisan('vaulter:collaboration:status', ['--json' => true])
        ->expectsOutputToContain('"total_pending_documents": 1')
        ->assertExitCode(0);

    $this->artisan('vaulter:collaboration:status', ['--node' => (string) $this->node->getKey(), '--json' => true])
        ->expectsOutputToContain('"pending_updates": 1')
        ->assertExitCode(0);

    $this->artisan('vaulter:collaboration:checkpoint', ['node' => (string) $this->node->getKey(), '--deadline' => '10', '--json' => true])
        ->expectsOutputToContain('"settled": true')
        ->assertExitCode(0);

    expect(Compaction::marker($this->node))->toBe([null, null]);

    FakeHub::install(online: false);
    Compaction::append($this->node, 'cmd-u2');

    $this->artisan('vaulter:collaboration:checkpoint', ['node' => (string) $this->node->getKey(), '--deadline' => '1'])
        ->assertExitCode(1);
});

it('continues a scoped checkpoint ticket after shift change without exposing payload or session fields', function (): void {
    FakeHub::install(online: false);
    $operator = Actor::user(AccessTestHelpers::user(1));
    $next = Actor::user(AccessTestHelpers::user(2));
    AccessTestHelpers::grant($this->node, RoleRegistry::WRITER, subjectId: 2);
    $hidden = Hub::document(level: RoleRegistry::WRITER, actorId: 3);
    $monitor = app(CheckpointMonitor::class);
    $node = (string) $this->node->getKey();
    expect($monitor->cards($operator, [$node])[0]['state'])->toBe('idle');
    Compaction::append($this->node, 'secret pending text');
    $ticket = $monitor->request($operator, $node);
    $this->travel(180)->seconds();
    $cards = $monitor->cards($next, [$node, $hidden->getKey()]);
    expect($cards)->toHaveCount(1)
        ->and($cards[0])->toMatchArray(['state' => 'stalled', 'request_id' => $ticket['request_id'], 'requested_sequence' => 1])
        ->and(json_encode($cards))->not->toContain('secret pending text', 'token', 'lease_owner', 'session');
    $waiting = $monitor->request($next, $node, $ticket['request_id']);
    expect($waiting['operator_id'])->toBe('2')
        ->and($waiting['waiting_seconds'])->toBeGreaterThanOrEqual(180);
    FakeHub::$online = true;
    $done = $monitor->request($next, $node, $ticket['request_id']);
    expect($done)->toMatchArray(['state' => 'covered', 'request_id' => $ticket['request_id'], 'checkpoint_sequence' => 1])
        ->and($monitor->request($next, $node, $ticket['request_id']))->toBe($done)
        ->and(FakeHub::$published)->toHaveCount(1);
    expect(fn () => $monitor->request($next, $node, 'missing'))->toThrow(LogicException::class);
});

it('does not return a replacement ticket to the previous operator during a drain', function (): void {
    FakeHub::install();
    $operator = Actor::user(AccessTestHelpers::user(1));
    $next = Actor::user(AccessTestHelpers::user(2));
    AccessTestHelpers::grant($this->node, RoleRegistry::WRITER, subjectId: 2);
    $node = (string) $this->node->getKey();
    Compaction::append($this->node, 'first');
    $replacement = null;
    // request() below drains again and re-enters this waiter; the flag ends that nested wait.
    $reentered = false;
    $waiter = Mockery::mock(DrainWaiter::class);
    $waiter->shouldReceive('wait')->twice()->andReturnUsing(function () use ($next, $node, &$replacement, &$reentered): bool {
        if ($reentered) {
            return false;
        }
        $reentered = true;
        FakeHub::compact();
        Compaction::append($this->node, 'later');
        $replacement = app(CheckpointMonitor::class)->request($next, $node);

        return true;
    });
    app()->instance(DrainWaiter::class, $waiter);
    $monitor = app(CheckpointMonitor::class);
    expect(fn () => $monitor->request($operator, $node, 'unknown'))->toThrow(LogicException::class, 'Unknown checkpoint request');
    expect(fn () => $monitor->request($operator, $node))->toThrow(LogicException::class, 'Unknown checkpoint request');
    expect($replacement)->toMatchArray(['requested_sequence' => 2, 'operator_id' => '2'])
        ->and($monitor->cards($next, [$node])[0]['request_id'])->toBe($replacement['request_id']);
});
