<?php

declare(strict_types=1);

use Illuminate\Support\Sleep;
use Vaulter\Collaboration\Review\ReviewCheckpoint;
use Vaulter\Collaboration\Review\ReviewCheckpoints;
use Vaulter\Collaboration\Review\ReviewTarget;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Compaction;
use Vaulter\Collaboration\Tests\Support\FakeHub;
use Vaulter\Documents\Data\Snapshots\DocumentRevisionSnapshot;
use Vaulter\Documents\Facades\Documents;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\ValueObjects\Access\Actor;

beforeEach(function (): void {
    Hub::configure();
    Sleep::fake(syncWithCarbon: true);
    FakeHub::install(online: false);
    $this->node = Hub::document(level: RoleRegistry::WRITER, actorId: 1);
    $this->id = (string) $this->node->getKey();
    $this->actor = Actor::user(AccessTestHelpers::user(1));
    $this->documents = Documents::in(Vaulter::drive($this->node->storage()->firstOrFail())->actingAs(AccessTestHelpers::user(1)));
    $this->first = $this->documents->revisions($this->id)->items[0]->id;
    $ack = Compaction::append($this->node, 'last paragraph');
    $this->target = new ReviewTarget($this->id, $ack->generation, $ack->seq, $ack->updateId, $ack->sha256);
    $this->review = app(ReviewCheckpoints::class);
});

it('waits across a hub restart and assigns exactly the selected document revision', function (): void {
    expect($this->review->prepare($this->actor, $this->target)->status)->toBe('waiting');
    FakeHub::$online = true;
    $candidate = $this->review->prepare($this->actor, $this->target);
    expect($candidate->status)->toBe('candidate')
        ->and($candidate->coveredThrough)->toBe(1)
        ->and(Hub::aggregate($this->node)->syncState->collab_state)->toBe('last paragraph');
    $assigned = [];
    $result = $this->review->accept($this->actor, $this->target, $candidate->revisionId, 1,
        function (ReviewCheckpoint $proof, DocumentRevisionSnapshot $revision) use (&$assigned): void {
            expect($proof->stateVersion)->toBe($revision->stateVersion);
            $assigned[] = $revision->id;
        });
    expect($result->status)->toBe('accepted')->and($assigned)->toBe([$candidate->revisionId]);
});

it('does not open a review on stale selection, forged receipt or changed generation', function (): void {
    FakeHub::$online = true;
    $wrong = new ReviewTarget($this->id, 0, 1, $this->target->updateId, str_repeat('0', 64));
    expect($this->review->prepare($this->actor, $wrong)->status)->toBe('invalid_receipt');
    $original = $this->review->prepare($this->actor, $this->target);
    Compaction::append($this->node, 'later paragraph');
    $fail = static fn (): never => throw new LogicException('Opened a stale review.');
    expect($this->review->accept($this->actor, $this->target, $original->revisionId, 1, $fail)->status)->toBe('waiting');
    $new = $this->review->prepare($this->actor, $this->target);
    expect($new->status)->toBe('selection_required')->and($new->coveredThrough)->toBe(2)
        ->and($new->revisionId)->not->toBe($original->revisionId)
        ->and($this->review->accept($this->actor, $this->target, $original->revisionId, 1, $fail)->status)->toBe('selection_required');
    $this->documents->restore($this->id, $this->first);
    expect($this->review->accept($this->actor, $this->target, $new->revisionId, 2, $fail)->status)->toBe('generation_changed');
});
