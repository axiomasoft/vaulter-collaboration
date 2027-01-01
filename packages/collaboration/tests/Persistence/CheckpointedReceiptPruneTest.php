<?php

declare(strict_types=1);

use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Str;
use Packman\Config\Exceptions\InvalidConfiguration;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Collaboration\Exceptions\CollaborationUpdateMismatchException;
use Vaulter\Collaboration\Persistence\AppendResult;
use Vaulter\Collaboration\Persistence\LogTables;
use Vaulter\Collaboration\Persistence\ReceiptRetention;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\Persistence\UpdateEnvelope;
use Vaulter\Collaboration\Persistence\UpdateLog;
use Vaulter\Collaboration\Review\ReviewCheckpoint;
use Vaulter\Collaboration\Review\ReviewCheckpoints;
use Vaulter\Collaboration\Review\ReviewTarget;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Compaction;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Support\Identity;
use Vaulter\ValueObjects\Access\Actor;

beforeEach(function (): void {
    Hub::configure();
    config()->set('vaulter-collaboration.compaction.trigger_updates', 1);
});

it('requires explicit boolean opt-in and a positive integer receipt window', function (): void {
    expect(app(CollaborationOptions::class)->receiptRetentionDays())->toBe(90)
        ->and(CollaborationOptions::fromArray([])->receiptRetentionDays())->toBe(90)
        ->and(app(CollaborationOptions::class)->receiptPruningEnabled())->toBeFalse()
        ->and(CollaborationOptions::fromArray([])->receiptPruningEnabled())->toBeFalse();

    foreach ([1, 'true', 'false', null] as $enabled) {
        expect(fn (): CollaborationOptions => CollaborationOptions::fromArray(['receipts' => ['prune_enabled' => $enabled]]))
            ->toThrow(InvalidConfiguration::class, 'receipts.prune_enabled');
    }
    foreach ([0, -1, 1.5, '7', true, null] as $days) {
        expect(fn (): CollaborationOptions => CollaborationOptions::fromArray(['receipts' => ['retention_days' => $days]]))
            ->toThrow(InvalidConfiguration::class, 'receipts.retention_days');
    }
    foreach ([null, ['unexpected' => 1]] as $section) {
        expect(fn (): CollaborationOptions => CollaborationOptions::fromArray(['receipts' => $section]))
            ->toThrow(InvalidConfiguration::class, 'receipts');
    }
});

it('keeps active receipts and accepts fresh UUIDv4 edits until legacy writers are retired', function (): void {
    $node = Hub::document();
    $legacy = Compaction::append($node, 'legacy');
    Compaction::publish(Compaction::leaseOf($node));
    app(LogTables::class)->table('collaboration_receipts')->update(['committed_at' => Carbon::now()->subDays(91)]);
    $pruner = app(ReceiptRetention::class);
    $cutoff = Carbon::now()->subDays(90);
    $head = Compaction::head($node) ?? throw new LogicException('Expected a head.');

    expect($pruner->candidates($cutoff)->valid())->toBeFalse()
        ->and($pruner->countDue($head, $cutoff))->toBe(0)
        ->and($pruner->pruneBatch($head, $cutoff))->toBe(0)
        ->and(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and(Compaction::rows('collaboration_receipts'))->toBe(1)
        ->and(Compaction::head($node)->receiptFloor)->toBeNull()
        ->and(Compaction::append($node, 'legacy', updateId: $legacy->updateId)->duplicate)->toBeTrue()
        ->and(Compaction::append($node, 'fresh', updateId: (string) Str::uuid())->seq)->toBe(2);
});

it('bounds each transaction and lets the scheduled command drain multiple batches', function (): void {
    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    $node = Hub::document();
    $log = app(LogTables::class);
    $count = ReceiptRetention::BATCH_SIZE * 2 + 1;
    $key = ['document_id' => Hub::aggregate($node)->getKey(), 'generation' => 0];
    $log->table('collaboration_heads')->insert($key + ['head_seq' => $count, 'checkpoint_seq' => $count]);
    $old = Carbon::now()->subDays(91);
    foreach (array_chunk(range(1, $count), 100) as $page) {
        $rows = [];
        foreach ($page as $seq) {
            $rows[] = $key + ['seq' => $seq, 'update_id' => (string) Str::uuid(), 'sha256' => hash('sha256', (string) $seq), 'committed_at' => $old];
        }
        $log->table('collaboration_receipts')->insert($rows);
    }

    $pruner = app(ReceiptRetention::class);
    $cutoff = Carbon::now()->subDays(90);
    $head = Compaction::head($node) ?? throw new LogicException('Expected a head.');
    expect($pruner->pruneBatch($head, $cutoff))->toBe(ReceiptRetention::BATCH_SIZE)
        ->and(Compaction::rows('collaboration_receipts'))->toBe(ReceiptRetention::BATCH_SIZE + 1)
        ->and(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and(Artisan::output())->toContain('Pruned '.(ReceiptRetention::BATCH_SIZE + 1).' checkpointed receipts')
        ->and(Compaction::rows('collaboration_receipts'))->toBe(0)
        ->and(Compaction::head($node)->headSeq)->toBe($count);
});

it('respects the configured cutoff, checkpoint coverage and dry-run without losing retained retries', function (): void {
    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    $node = Hub::document();
    $now = Carbon::now()->startOfSecond();
    Carbon::setTestNow($now);
    $old = Compaction::append($node, 'old');
    $boundary = Compaction::append($node, 'boundary');
    $recent = Compaction::append($node, 'recent');
    $tail = Compaction::append($node, 'tail');
    Compaction::publish(Compaction::leaseOf($node), through: $recent->seq);
    $rows = app(LogTables::class)->rows('collaboration_receipts', $old->documentId, $old->generation);
    (clone $rows)->whereIn('seq', [$old->seq, $tail->seq])->update(['committed_at' => $now->copy()->subDays(3)]);
    (clone $rows)->where('seq', $boundary->seq)->update(['committed_at' => $now->copy()->subDays(2)]);

    expect(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and($rows->count())->toBe(4);
    config()->set('vaulter-collaboration.receipts.retention_days', PHP_INT_MAX);
    expect(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and($rows->count())->toBe(4);
    config()->set('vaulter-collaboration.receipts.retention_days', 2);
    expect(Artisan::call('vaulter:collaboration:prune', ['--dry-run' => true]))->toBe(0)
        ->and(Artisan::output())->toContain('Would prune 1 checkpointed receipt')
        ->and($rows->count())->toBe(4)
        ->and(Compaction::head($node)?->receiptFloor)->toBeNull()
        ->and(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and($rows->orderBy('seq')->pluck('update_id')->all())->toBe([$boundary->updateId, $recent->updateId, $tail->updateId])
        ->and(Compaction::append($node, 'boundary', updateId: $boundary->updateId)->duplicate)->toBeTrue()
        ->and(Compaction::append($node, 'tail', updateId: $tail->updateId)->seq)->toBe($tail->seq)
        ->and(Compaction::seqs($node))->toBe([$tail->seq])
        ->and(Compaction::marker($node))->toBe([0, $tail->seq]);
});

it('rolls back the replay floor with the batch and rechecks retirement under lock', function (): void {
    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    $node = Hub::document();
    Compaction::append($node, 'old');
    Compaction::publish(Compaction::leaseOf($node));
    $log = app(LogTables::class);
    $log->table('collaboration_receipts')->update(['committed_at' => Carbon::now()->subDays(91)]);
    $pruner = app(ReceiptRetention::class);
    $cutoff = Carbon::now()->subDays(90);
    $candidate = $pruner->candidates($cutoff)->current();
    app(VaulterDatabase::class)->connection()->listen(static function (QueryExecuted $query): void {
        if (str_starts_with($query->sql, 'delete from') && str_contains($query->sql, 'collaboration_receipts')) {
            throw new RuntimeException('Interrupted receipt prune');
        }
    });

    expect(fn (): int => $pruner->pruneBatch($candidate, $cutoff))->toThrow(RuntimeException::class, 'Interrupted receipt prune')
        ->and(Compaction::rows('collaboration_receipts'))->toBe(1)
        ->and(Compaction::head($node)?->receiptFloor)->toBeNull();
    $log->table('collaboration_heads')->update(['retired_at' => Carbon::now()]);
    expect($pruner->pruneBatch($candidate, $cutoff))->toBe(0)
        ->and(Compaction::rows('collaboration_receipts'))->toBe(1);
});

it('refuses pruned UUIDv4 and UUIDv7 replays even after increasing retention and allows new edits', function (): void {
    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    $node = Hub::document();
    $old = Carbon::now()->subDays(91);
    Compaction::append($node, 'seed');
    $legacy = Compaction::append($node, 'legacy');
    $timed = Compaction::append($node, 'timed', updateId: (string) Str::uuid7($old));
    $next = Compaction::append($node, 'next');
    Compaction::publish(Compaction::leaseOf($node), through: $timed->seq);
    $rows = app(LogTables::class)->table('collaboration_receipts');
    $rows->update(['committed_at' => $old]);
    (clone $rows)->where('seq', $next->seq)->update(['committed_at' => Carbon::now()->subDays(181)]);
    expect(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and($rows->count())->toBe(1);

    // A second pass with a longer retention period must not lower the recorded floor.
    Compaction::publish(Compaction::leaseOf($node));
    config()->set('vaulter-collaboration.receipts.retention_days', 180);
    expect(Artisan::call('vaulter:collaboration:prune'))->toBe(0);
    config()->set('vaulter-collaboration.receipts.prune_enabled', false);
    foreach (['legacy' => $legacy, 'timed' => $timed, 'changed' => $timed] as $payload => $update) {
        Hub::callV2('append', Hub::appendBody($node, $payload, $update->updateId), Hub::token($node))
            ->assertStatus(422)
            ->assertJsonPath('code', 'collaboration_update_mismatch')
            ->assertJsonPath('meta.context.reason', 'receipt_expired');
    }
    expect(Compaction::head($node)?->headSeq)->toBe($next->seq)
        ->and(Compaction::seqs($node))->toBe([])
        ->and($rows->count())->toBe(0)
        ->and(Compaction::marker($node))->toBe([null, null]);
    $fresh = Compaction::append($node, 'fresh', updateId: (string) Str::uuid7());
    expect($fresh->seq)->toBe($next->seq + 1)
        ->and(Compaction::append($node, 'fresh', updateId: $fresh->updateId)->duplicate)->toBeTrue();
});

it('compares UUIDv7 timestamps bytewise and retains the exact floor and higher digit runs', function (): void {
    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    $helpers = app(SchemaHelpers::class);
    $db = $helpers->dbConnection();
    if ($db->getDriverName() === 'pgsql' && $db->selectOne("SELECT 1 FROM pg_collation WHERE collprovider = 'i' LIMIT 1") !== null) {
        // Numeric ICU treats 9abc as smaller than 6800. This test transaction restores the column.
        $table = $db->getQueryGrammar()->wrapTable($helpers->table('collaboration_receipts'));
        $db->statement("CREATE COLLATION receipt_numeric (provider = icu, locale = 'und-u-kn-true')");
        $db->statement("ALTER TABLE {$table} ALTER COLUMN update_id TYPE char(36) COLLATE receipt_numeric");
    }

    $node = Hub::document();
    $cutoff = Carbon::createFromTimestamp(1700000000);
    $below = '018bcfe5-67ff-7000-8000-000000000001';
    $equal = '018bcfe5-6800-7000-8000-000000000002';
    $above = '018bcfe5-9abc-7000-8000-000000000003';
    foreach ([$below, $equal, $above] as $id) {
        Compaction::append($node, $id, updateId: $id);
    }
    Compaction::publish(Compaction::leaseOf($node));
    $rows = app(LogTables::class)->table('collaboration_receipts');
    $rows->update(['committed_at' => $cutoff->copy()->subDay()]);
    $pruner = app(ReceiptRetention::class);
    $head = $pruner->candidates($cutoff)->current();

    expect($pruner->countDue($head, $cutoff))->toBe(1)
        ->and($pruner->pruneBatch($head, $cutoff))->toBe(1)
        ->and(Compaction::head($node)?->receiptFloor)->toBe('018bcfe5-6800')
        ->and($rows->orderBy('seq')->pluck('update_id')->all())->toBe([$equal, $above])
        ->and(fn (): AppendResult => Compaction::append($node, $below, updateId: $below))
        ->toThrow(CollaborationUpdateMismatchException::class)
        ->and(Compaction::append($node, $above, updateId: $above)->duplicate)->toBeTrue();
});

it('retains the exact checkpointed receipt until all pending reviews accept their selection', function (): void {
    $node = Hub::document();
    $actor = Actor::user(AccessTestHelpers::user(1));
    $review = app(ReviewCheckpoints::class);
    Compaction::append($node, 'seed');
    $edit = Compaction::append($node, 'review me');
    Compaction::publish(Compaction::leaseOf($node));
    $id = Identity::stringify($node->getKey());
    $target = new ReviewTarget($id, $edit->generation, $edit->seq, $edit->updateId, $edit->sha256);
    $other = new ReviewTarget($id, $edit->generation, $edit->seq, $edit->updateId, $edit->sha256, requestId: 'other');
    $candidate = $review->prepare($actor, $target);
    $revision = $candidate->revisionId ?? throw new LogicException('Expected a review candidate.');
    expect($review->prepare($actor, $target)->status)->toBe('candidate')
        ->and($review->prepare($actor, $other)->status)->toBe('candidate');

    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    $rows = app(LogTables::class)->table('collaboration_receipts');
    $rows->update(['committed_at' => Carbon::now()->subDays(91)]);
    expect(Artisan::call('vaulter:collaboration:prune', ['--dry-run' => true]))->toBe(0)
        ->and(Artisan::output())->toContain('Would prune 1 checkpointed receipt')
        ->and(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and($rows->pluck('update_id')->all())->toBe([$edit->updateId]);

    $assign = static fn (): null => null;
    $fail = static fn (): never => throw new RuntimeException('Assignment failed');
    expect($review->accept($actor, $target, $revision, $edit->seq, $assign)->status)->toBe('accepted')
        ->and(fn (): ReviewCheckpoint => $review->accept($actor, $other, $revision, $edit->seq, $fail))
        ->toThrow(RuntimeException::class, 'Assignment failed')
        ->and(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and($rows->count())->toBe(1)
        ->and($review->accept($actor, $other, $revision, $edit->seq, $assign)->status)->toBe('accepted')
        ->and(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and($rows->count())->toBe(0);
});

it('protects a waiting review across compaction without pinning a forged receipt', function (): void {
    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    $node = Hub::document();
    $actor = Actor::user(AccessTestHelpers::user(1));
    $review = app(ReviewCheckpoints::class);
    $seed = Compaction::append($node, 'seed');
    $edit = Compaction::append($node, 'pending');
    $id = Identity::stringify($node->getKey());
    $forged = new ReviewTarget($id, $seed->generation, $seed->seq, $seed->updateId, str_repeat('0', 64));
    $target = new ReviewTarget($id, $edit->generation, $edit->seq, $edit->updateId, $edit->sha256);
    $fail = static fn (): never => throw new LogicException('Opened a stale review.');
    expect($review->prepare($actor, $forged)->status)->toBe('invalid_receipt')
        ->and($review->accept($actor, $target, 'stale', $edit->seq, $fail)->status)->toBe('waiting');

    Compaction::publish(Compaction::leaseOf($node));
    $rows = app(LogTables::class)->table('collaboration_receipts');
    $rows->update(['committed_at' => Carbon::now()->subDays(91)]);
    expect(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and($rows->pluck('update_id')->all())->toBe([$edit->updateId])
        ->and($review->prepare($actor, $target)->status)->toBe('candidate');
});

it('keeps an ahead-of-clock UUID until the cutoff covers it and rejects far future IDs', function (): void {
    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    $node = Hub::document();
    $id = (string) Str::uuid7();
    Compaction::append($node, 'seed', updateId: $id);
    Compaction::publish(Compaction::leaseOf($node));
    app(LogTables::class)->table('collaboration_receipts')->update(['committed_at' => Carbon::now()->subDays(91)]);
    expect(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and(Compaction::append($node, 'seed', updateId: $id)->duplicate)->toBeTrue()
        ->and(fn (): AppendResult => Compaction::append($node, 'future', updateId: (string) Str::uuid7(Carbon::now()->addDays(2))))
        ->toThrow(CollaborationUpdateMismatchException::class, 'ahead');
});

it('preserves exact strict receipts for overlapping client clocks after compaction and pruning', function (): void {
    config()->set('vaulter-collaboration.receipts.prune_enabled', true);
    config()->set('vaulter-collaboration.compaction.strict_trigger_updates', 1);
    $node = Hub::document();
    $nodeId = Identity::stringify($node->getKey());
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $owner = (string) Str::uuid();
    $db->transaction(static function () use ($nodeId, $owner): void {
        $locked = app(CollaborativeState::class)->lock($nodeId);
        $rooms = app(RoomOwnership::class);
        $rooms->selectProfile($locked, strict: true);
        $rooms->acquire($locked, $owner);
    });
    $log = app(UpdateLog::class);
    $seed = new UpdateEnvelope(0, (string) Str::uuid(), 'seed', hash('sha256', 'seed'), 'server', Hub::aggregate($node)->state_version);
    $edit = new UpdateEnvelope(0, (string) Str::uuid(), 'edit', hash('sha256', 'edit'));
    $authorize = static fn (): null => null;
    $log->appendFenced($nodeId, $seed, $owner, 1, 0, $authorize);
    $log->appendFenced($nodeId, $edit, $owner, 1, 1, $authorize);
    Compaction::publish(Compaction::leaseOf($node));
    app(LogTables::class)->table('collaboration_receipts')->update(['committed_at' => Carbon::now()->subDays(365)]);
    $head = Compaction::head($node) ?? throw new LogicException('Expected a strict head.');
    expect(app(ReceiptRetention::class)->pruneBatch($head, Carbon::now()->subDays(90)))->toBe(0)
        ->and(Artisan::call('vaulter:collaboration:prune'))->toBe(0)
        ->and(Compaction::rows('collaboration_receipts'))->toBe(2);
    $overlap = static fn (UpdateEnvelope $update): AppendResult => $log->appendFenced($nodeId, $update, $owner, 1, 2, $authorize, receiptOnly: true);
    $retry = $overlap($edit);
    expect($retry->duplicate)->toBeTrue()
        ->and($retry->seq)->toBe(2)
        ->and(fn (): AppendResult => $overlap(new UpdateEnvelope(0, $edit->updateId, 'other', hash('sha256', 'other'))))->toThrow(CollaborationUpdateMismatchException::class)
        ->and(fn (): AppendResult => $overlap(new UpdateEnvelope(0, (string) Str::uuid(), 'edit', $edit->claimedSha256)))->toThrow(RoomWriteConflict::class, 'client_id_conflict')
        ->and(Compaction::seqs($node))->toBe([]);
});
