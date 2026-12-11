<?php

declare(strict_types=1);

use Illuminate\Support\Str;
use Vaulter\Collaboration\Persistence\NativeJournal;
use Vaulter\Collaboration\Persistence\UpdateEnvelope;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Compaction;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Contracts\CollaborationProtocolDriver;
use Vaulter\Documents\Data\Collaboration\CollaborationGrant;
use Vaulter\Documents\Data\Collaboration\CollaborationMode;
use Vaulter\Documents\Data\Collaboration\CollaborationSession;
use Vaulter\Documents\Fixtures\HistoricalRichTextType;
use Vaulter\Documents\State\CheckpointPublication;
use Vaulter\Documents\State\CollaborationStateBinding;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Documents\Types\DocumentTypeRegistry;
use Vaulter\Kernel;
use Vaulter\Modules\CompiledModules;
use Vaulter\Modules\SlotContribution;

it('resets tail counters when native journal append writes a covering checkpoint', function (): void {
    require_once __DIR__.'/../Support/HistoricalRichTextType.php';
    Hub::configure();

    $type = new HistoricalRichTextType;
    $type->protocol = 'acme-native';
    $type->format = 'native-update-v1';
    $registry = new DocumentTypeRegistry(app());
    $registry->register($type);
    $registry->freeze();
    app()->instance(DocumentTypeRegistry::class, $registry);

    $driver = new class implements CollaborationProtocolDriver
    {
        public function protocol(): string
        {
            return 'acme-native';
        }

        public function version(): string
        {
            return 'acme-native/1';
        }

        public function supportsState(string $documentType, string $stateFormat, int $schemaVersion, bool $hasCheckpoint, CollaborationMode $mode): bool
        {
            return $documentType === 'vaulter/rich-text' && $stateFormat === 'native-update-v1' && $schemaVersion === 1;
        }

        public function issueSession(CollaborationGrant $grant): CollaborationSession
        {
            throw new LogicException('This fixture exercises NativeJournal directly.');
        }
    };

    $compiled = app(Kernel::class)->compiled();
    $contributions = $compiled->contributions;
    $contributions[CollaborationProtocolDriver::class][] = new SlotContribution(
        CollaborationProtocolDriver::class, 'test.native.protocol', 'collaboration', $driver::class, key: 'acme-native',
    );
    $kernel = new Kernel(app());
    $kernel->seal(new CompiledModules(...array_replace(get_object_vars($compiled), ['contributions' => $contributions])));
    app()->instance(Kernel::class, $kernel);

    $node = Hub::document();
    $db = app(VaulterDatabase::class);
    $db->write(fn () => Hub::aggregate($node)->forceFill(['write_mode' => 'journal'])->save());
    $journal = app(NativeJournal::class);
    $owner = (string) Str::uuid();

    [$fence] = $db->transaction(function () use ($node, $journal, $owner): array {
        $locked = app(CollaborativeState::class)->lock($node->getKey());
        $journal->initialize($locked, 'acme-native/1');
        $lease = $journal->acquire($locked, $owner);

        return [$lease['owner_fence']];
    });

    $envelope = new UpdateEnvelope(
        generation: 0,
        updateId: (string) Str::uuid(),
        payload: 'native-update',
        claimedSha256: hash('sha256', 'native-update'),
        origin: 'server',
        seedStateVersion: Hub::aggregate($node)->state_version,
    );

    $stateVersion = $db->transaction(function () use ($node, $journal, $owner, $fence, $envelope): int {
        $locked = app(CollaborativeState::class)->lock($node->getKey());
        $binding = $locked->binding ?? new CollaborationStateBinding('acme-native', 'native-update-v1', $locked->schemaVersion, $locked->generation);

        return $journal->append(
            document: $locked,
            owner: $owner,
            fence: $fence,
            base: 0,
            update: $envelope,
            checkpoint: new CheckpointPublication(
                binding: $binding,
                expectedStateVersion: $locked->stateVersion,
                coveredThrough: 1,
                collabState: 'native-merged',
                content: Hub::tiptap('Native merged'),
                stateFormat: $binding->stateFormat,
            ),
        );
    });

    $head = Compaction::head($node);

    expect($head)->not->toBeNull()
        ->and($head?->headSeq)->toBe(1)
        ->and($head?->checkpointSeq)->toBe(1)
        ->and($head?->checkpointVersion)->toBe($stateVersion)
        ->and($head?->tailBytes)->toBe(0)
        ->and($head?->tailWireBytes)->toBe(0)
        ->and($head?->tailOldestAt)->toBeNull()
        ->and($head?->tailLatestAt)->toBeNull();
});
