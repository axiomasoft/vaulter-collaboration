<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use DomainException;
use Packman\Attributes\Internal;
use Psr\Log\LoggerInterface;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Data\Snapshots\DocumentSnapshot;
use Vaulter\Documents\Facades\Documents;
use Vaulter\Documents\State\CheckpointPublication;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Documents\State\LockedDocumentState;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\ValueObjects\Access\Actor;

/** Operator-only export and optional abandonment of the exact refused prefix. */
#[Internal]
final readonly class RefusedRecovery
{
    public function __construct(
        private VaulterDatabase $database,
        private CollaborativeState $state,
        private LogTables $log,
        private UpdateLog $updates,
        private LoggerInterface $audit,
    ) {}

    /** Returns the new generation, or null for an export alone. */
    public function run(string $document, int $generation, int $through, string $path, string $operator, bool $discard): ?int
    {
        [$node, $head, $snapshot] = $this->database->transaction(function () use ($document, $generation, $through): array {
            [$locked, $head] = $this->lockRefused($document, $generation, $through);

            return [$locked->nodeId, $head, $this->updates->read($locked)];
        });

        $metadata = [
            'document_id' => $document,
            'node_id' => $node,
            'generation' => $generation,
            'checkpoint_seq' => $snapshot->checkpointSeq,
            'checkpoint_version' => $snapshot->stateVersion,
            'head_seq' => $through,
            'compaction_refusal' => $head->compactionRefusal,
            'refused_at' => $head->refusedAt?->toIso8601ZuluString(),
            'refusal_count' => $head->refusalCount,
            'operator' => $operator,
        ];
        $seq = $snapshot->checkpointSeq;
        foreach ($snapshot->tail as $update) {
            if ($update['seq'] !== ++$seq) {
                throw new DomainException('The log contains a gap.');
            }
        }
        if ($seq !== $through) {
            throw new DomainException('The log is incomplete.');
        }
        // Never hold document locks during file I/O. Only a complete, private new file permits a restore.
        $digest = $this->export($path, json_encode($metadata + [
            'type' => $snapshot->type,
            'schema_version' => $snapshot->schemaVersion,
            'protocol' => $snapshot->binding->protocol,
            'state_format' => $snapshot->binding->stateFormat,
            'profile' => $snapshot->profile,
            'checkpoint' => $snapshot->checkpoint === null ? null : base64_encode($snapshot->checkpoint),
            'content' => $snapshot->content,
            'tail' => $snapshot->tail,
        ], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES));
        $metadata['export_sha256'] = $digest;
        $this->audit->notice('collaboration.refused_exported', $metadata + ['discard_requested' => $discard]);
        if (!$discard) {
            return null;
        }

        $reason = sprintf('recover-refused %s gen %d seq %d sha256 %s', $operator, $generation, $through, $digest);
        $restored = $this->database->transaction(function () use ($document, $generation, $through, $node, $snapshot, $reason): DocumentSnapshot {
            [$locked, $head] = $this->lockRefused($document, $generation, $through);
            if ($locked->nodeId !== $node || $head->checkpointSeq !== $snapshot->checkpointSeq
                || $locked->stateVersion !== $snapshot->stateVersion || $locked->binding === null
                || !$locked->binding->sameAs($snapshot->binding)) {
                throw new DomainException('The checkpoint changed during export.');
            }

            // Documents blocks restore while pending. Resolve the explicitly discarded range against
            // the unchanged settled state, only inside the restore transaction. Never advance the old
            // log's checkpoint sequence or delete any of its updates.
            $outcome = $this->state->publishCheckpoint($locked, new CheckpointPublication(
                binding: $locked->binding,
                expectedStateVersion: $locked->stateVersion,
                coveredThrough: $through,
                collabState: $locked->collabState,
                content: $locked->content,
                actor: Actor::system($reason)->ref(),
            ));
            if (!$outcome->published || $outcome->changed || $outcome->pending !== null) {
                throw new DomainException('Could not preserve the settled checkpoint.');
            }

            $drive = Vaulter::findDriveById($locked->driveId) ?? throw new DomainException('Drive unavailable.');
            $documents = Documents::in($drive->asSystem($reason));
            $current = $documents->content($node);
            // Compaction can advance the working state between immutable revision snapshots.
            $source = $current->dirty ? $documents->snapshot($node, 'Before refused log recovery') : $current->revision;
            if ($source === null || $source->stateVersion !== $locked->stateVersion) {
                throw new DomainException('The settled revision is unavailable.');
            }
            $restored = $documents->restore($node, $source, $locked->stateVersion);
            if ($restored->epoch !== $generation + 1 || $this->log->lockHead($document, $generation)?->retiredAt === null) {
                throw new DomainException('The refused generation did not close.');
            }

            return $restored;
        });

        $this->audit->warning('collaboration.refused_recovered', $metadata + [
            'new_generation' => $restored->epoch,
            'restored_from' => $restored->revision?->restoredFromRevisionId,
            'revision_id' => $restored->headRevisionId,
        ]);

        return $restored->epoch;
    }

    /** @return array{LockedDocumentState, Head} */
    private function lockRefused(string $document, int $generation, int $through): array
    {
        $locked = $this->state->lockByDocumentId($document);
        if ($locked === null || $locked->generation !== $generation || $locked->binding === null
            || $locked->pending?->throughSeq !== $through || !$locked->pending->binding->sameAs($locked->binding)) {
            throw new DomainException('No matching pending document, generation and sequence.');
        }
        $head = $this->log->lockHead($document, $generation);
        if ($head === null || $head->retiredAt !== null || $head->compactionRefusal !== 'projection_loss'
            || $head->refusedThroughSeq !== $through || $head->headSeq !== $through
            || $head->checkpointVersion !== $locked->stateVersion || $head->checkpointSeq >= $through) {
            throw new DomainException('The current log does not match the refused range. Check collaboration status.');
        }

        return [$locked, $head];
    }

    private function export(string $path, string $json): string
    {
        $mask = umask(0077);
        try {
            $file = @fopen($path, 'xb');
        } finally {
            umask($mask);
        }
        if ($file === false) {
            throw new DomainException('Cannot create export. Choose a new file in a private local directory.');
        }
        try {
            if (fwrite($file, $json) !== strlen($json) || !fflush($file) || !fsync($file)) {
                throw new DomainException('Failed to write the complete export.');
            }
        } finally {
            fclose($file);
        }

        return hash('sha256', $json);
    }
}
