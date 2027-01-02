<?php

declare(strict_types=1);

use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Log\Events\MessageLogged;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Log;
use Vaulter\Collaboration\CollaborationCallResolver;
use Vaulter\Collaboration\Exceptions\CollaborationCheckpointConflictException;
use Vaulter\Collaboration\Exceptions\CollaborationEpochMismatchException;
use Vaulter\Collaboration\Persistence\AppendResult;
use Vaulter\Collaboration\Persistence\CheckpointResult;
use Vaulter\Collaboration\Persistence\CompactionLease;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Compaction;

beforeEach(function (): void {
    Hub::configure();
    config()->set('vaulter-collaboration.compaction.trigger_updates', 1);
    $this->node = Hub::document();
    $this->path = sys_get_temp_dir().'/refused-'.bin2hex(random_bytes(12)).'.json';
    $this->args = [
        'document' => (string) Hub::aggregate($this->node)->getKey(),
        '--generation' => '0',
        '--through' => '1',
        '--operator' => 'ops-123',
        '--export' => $this->path,
    ];
});

afterEach(function (): void {
    if (is_file($this->path)) {
        unlink($this->path);
    }
});

/** @return array<string, mixed> */
function projectionRefusal(CompactionLease $lease): array
{
    return ['document' => $lease->nodeId, 'generation' => $lease->log->generation, 'lease_token' => $lease->token, 'reason' => 'projection_loss'];
}

it('records only a current signed refusal once per lease and clears it only on covering publication', function (): void {
    Compaction::append($this->node, 'seed');
    Compaction::append($this->node, 'secret');
    $lease = Compaction::leaseOf($this->node);
    $body = projectionRefusal($lease);
    $this->postJson('api/vaulter/v1/collaboration/hub/compaction/refuse', $body)->assertUnauthorized();
    Hub::callV2('compaction/refuse', $body, null, null)->assertConflict();
    Hub::callV2('compaction/refuse', [...$body, 'reason' => 'arbitrary text'], null)->assertStatus(422);
    Hub::callV2('compaction/refuse', [...$body, 'generation' => 1], null)->assertConflict();
    Hub::callV2('compaction/refuse', [...$body, 'lease_token' => 'wrong'], null)->assertConflict();
    expect(Compaction::head($this->node)->refusalCount)->toBe(0);
    $timestamp = now()->getTimestamp();
    $endpoint = '/collaboration/hub/compaction/refuse';
    $this->postJson('api/vaulter/v1'.$endpoint, $body, [
        'X-Vaulter-Collab-Protocol' => '2',
        CollaborationCallResolver::TIMESTAMP_HEADER => (string) $timestamp,
        CollaborationCallResolver::SIGNATURE_V2_HEADER => CollaborationCallResolver::signatureV2(
            json_encode($body, JSON_THROW_ON_ERROR), Hub::WEBHOOK_SECRET, $timestamp, 'hub-to-php', 'POST', $endpoint),
    ])->assertOk()->assertJsonPath('recorded', true);
    Hub::callV2('compaction/refuse', $body, null)->assertOk();
    $head = Compaction::head($this->node);
    expect($head->refusalCount)->toBe(1)
        ->and($head->refusedAt)->not->toBeNull()
        ->and($head->compactionRefusal)->toBe('projection_loss')
        ->and($head->refusedThroughSeq)->toBe(2)
        ->and(Compaction::marker($this->node))->toBe([0, 2])
        ->and(Compaction::seqs($this->node))->toBe([1, 2])
        ->and(Compaction::lease())->toBe([])
        ->and(fn (): CheckpointResult => Compaction::publish($lease))->toThrow(CollaborationCheckpointConflictException::class);

    Compaction::expireLease($this->node);
    Hub::callV2('compaction/refuse', $body, null)->assertConflict();
    $next = Compaction::leaseOf($this->node);
    Hub::callV2('compaction/refuse', projectionRefusal($next), null)->assertOk();
    expect(Compaction::head($this->node)->refusalCount)->toBe(2);

    $this->artisan('vaulter:collaboration:status', ['--json' => true])
        ->expectsOutputToContain('"refused_documents": 1')->expectsOutputToContain('"refusal_count": 2')->assertSuccessful();
    $this->artisan('vaulter:collaboration:status', ['--node' => $lease->nodeId, '--json' => true])
        ->expectsOutputToContain('"compaction_refusal": "projection_loss"')->expectsOutputToContain('"refused_through_seq": 2')->assertSuccessful();
    $this->artisan('vaulter:collaboration:status')->expectsOutputToContain('projection_loss')->assertSuccessful();
    Compaction::expireLease($this->node);
    Compaction::publish(Compaction::leaseOf($this->node), 1);
    expect(Compaction::head($this->node)->refusalCount)->toBe(2);
    Compaction::publish(Compaction::leaseOf($this->node));
    $head = Compaction::head($this->node);
    expect($head->compactionRefusal)->toBeNull()->and($head->refusedAt)->toBeNull()
        ->and($head->refusalCount)->toBe(0)->and(Compaction::marker($this->node))->toBe([null, null]);
});

it('exports privately without mutation by default and fails closed on an existing path or stale head', function (): void {
    Compaction::append($this->node, 'seed');
    $args = $this->args + ['--discard-pending' => true];
    $this->artisan('vaulter:collaboration:recover-refused', $args)->assertFailed();
    expect(file_exists($this->path))->toBeFalse();
    Hub::callV2('compaction/refuse', projectionRefusal(Compaction::leaseOf($this->node)), null)->assertOk();
    $this->artisan('vaulter:collaboration:recover-refused', $this->args)->assertSuccessful();
    expect(fileperms($this->path) & 0777)->toBe(0600)
        ->and(Compaction::marker($this->node))->toBe([0, 1]);
    $this->artisan('vaulter:collaboration:recover-refused', $args)->assertFailed();
    unlink($this->path);
    Compaction::append($this->node, 'later');
    $this->artisan('vaulter:collaboration:recover-refused', $args)->assertFailed();
    $this->artisan('vaulter:collaboration:recover-refused', [...$args, '--through' => '2'])->assertFailed();
    expect(file_exists($this->path))->toBeFalse()->and(Compaction::marker($this->node))->toBe([0, 2]);
});

it('exports the complete raw log, audits the discard, restores the settled state and fences old writers', function (bool $checkpoint): void {
    if ($checkpoint) {
        Compaction::append($this->node, "settled\x00");
        Compaction::publish(Compaction::leaseOf($this->node));
    }
    $before = Hub::aggregate($this->node);
    $update = Compaction::append($this->node, "lost\xff");
    $lease = Compaction::leaseOf($this->node);
    Hub::callV2('compaction/refuse', projectionRefusal($lease), null)->assertOk();
    $beforeState = $before->syncState?->collab_state;
    $beforeHash = $before->payload->content_hash;
    Log::spy();
    $result = Artisan::call('vaulter:collaboration:recover-refused', [...$this->args, '--through' => (string) $update->seq, '--discard-pending' => true]);
    expect($result)->toBe(0, Artisan::output());
    $json = file_get_contents($this->path);
    $raw = json_decode($json, true, flags: JSON_THROW_ON_ERROR);
    expect($raw['checkpoint'])->toBe($checkpoint ? base64_encode("settled\x00") : null)
        ->and($raw['tail'])->toBe($lease->log->tail)
        ->and($json)->not->toContain($lease->token)
        ->and(Compaction::head($this->node, 0)->retiredAt)->not->toBeNull()
        ->and(Compaction::seqs($this->node, 0))->toBe([$update->seq])
        ->and(Compaction::marker($this->node))->toBe([null, null])
        ->and(Hub::aggregate($this->node)->collab_epoch)->toBe(1)
        ->and(Hub::aggregate($this->node)->syncState?->collab_state)->toBe($beforeState)
        ->and(Hub::aggregate($this->node)->payload->content_hash)->toBe($beforeHash)
        ->and(Hub::aggregate($this->node)->currentRevision->restored_from_revision_id)->not->toBeNull()
        ->and(fn (): AppendResult => Compaction::append($this->node, 'late', 0))->toThrow(CollaborationEpochMismatchException::class);
    Log::shouldHaveReceived('warning')->with('collaboration.refused_recovered', Mockery::on(
        fn (array $context): bool => $context['operator'] === 'ops-123' && $context['export_sha256'] === hash('sha256', $json)
            && $context['new_generation'] === 1 && $context['restored_from'] !== null,
    ))->once();
})->with([false, true]);

it('stops if an edit arrives between the private export and the discard', function (): void {
    Compaction::append($this->node, 'seed');
    Hub::callV2('compaction/refuse', projectionRefusal(Compaction::leaseOf($this->node)), null)->assertOk();
    Event::listen(MessageLogged::class, function (MessageLogged $event): void {
        if ($event->message === 'collaboration.refused_exported') {
            Compaction::append($this->node, 'new edit');
        }
    });
    $this->artisan('vaulter:collaboration:recover-refused', $this->args + ['--discard-pending' => true])->assertFailed();
    expect(file_exists($this->path))->toBeTrue()
        ->and(Compaction::marker($this->node))->toBe([0, 2])
        ->and(Compaction::seqs($this->node))->toBe([1, 2])
        ->and(Compaction::head($this->node)->retiredAt)->toBeNull();
});

it('rolls back the pending marker and generation on failure during restore', function (): void {
    Compaction::append($this->node, 'seed');
    Hub::callV2('compaction/refuse', projectionRefusal(Compaction::leaseOf($this->node)), null)->assertOk();
    $interrupted = false;
    DB::listen(static function (QueryExecuted $query) use (&$interrupted): void {
        if (str_starts_with(strtolower($query->sql), 'update ') && str_contains($query->sql, 'collaboration_heads') && str_contains($query->sql, 'retired_at')) {
            $interrupted = true;
            throw new RuntimeException('Interrupted retirement.');
        }
    });
    $this->artisan('vaulter:collaboration:recover-refused', $this->args + ['--discard-pending' => true])->assertFailed();
    expect($interrupted)->toBeTrue()
        ->and(file_exists($this->path))->toBeTrue()
        ->and(Hub::aggregate($this->node)->collab_epoch)->toBe(0)
        ->and(Compaction::marker($this->node))->toBe([0, 1])
        ->and(Compaction::head($this->node)->retiredAt)->toBeNull();
});
